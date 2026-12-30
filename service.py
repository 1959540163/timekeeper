"""
TimeKeeper 业务逻辑层
口径（2026-12-08 确认）：
  1. 周窗口固定为「最近一个完整的周一 00:00 ~ 周日 23:59」
  2. 缺失 = 该员工当日没有任何提交记录；异表 = 分支内有工作的员工，日总工时 != 8h
  3. 请假由员工自己填写时长，计入当日总工时
  4. 全部实时计算，不冻结快照
  5. 分支导出 = 该节点整棵子树
"""
import json
import math
from datetime import date, timedelta

import db
from db import (ROLE_ADMIN, ROLE_MANAGER, ROLE_LEADER, ROLE_STAFF,
                COST_FACTOR_MIN, COST_FACTOR_MAX, default_cost_factor,
                node_path, descendant_ids)

STANDARD_HOURS = 8.0

# 员工状态：软停用而不删除，保留历史记录与汇总数据
STATUS_ACTIVE = "active"
STATUS_LEAVE = "leave"
STATUS_RESIGNED = "resigned"
EMPLOYEE_STATUSES = {STATUS_ACTIVE, STATUS_LEAVE, STATUS_RESIGNED}
STATUS_LABELS = {
    STATUS_ACTIVE: "在职",
    STATUS_LEAVE: "休假",
    STATUS_RESIGNED: "离职",
}


def normalize_status(value):
    """把 UI / API / 历史数据中的状态写法归一为内部枚举。"""
    if value is None or value == "":
        return STATUS_ACTIVE
    s = str(value).strip().lower()
    if s in (STATUS_ACTIVE, "在职", "1", "true"):
        return STATUS_ACTIVE
    if s in (STATUS_LEAVE, "休假", "请假", "vacation"):
        return STATUS_LEAVE
    if s in (STATUS_RESIGNED, "离职", "停用", "inactive", "0", "false"):
        return STATUS_RESIGNED
    raise ValueError("员工状态无效：%s" % value)


def normalize_cost_factor(value):
    """校验并归一成本系数，范围 0~1。"""
    if value is None or value == "":
        return None
    try:
        f = float(value)
    except (TypeError, ValueError):
        raise ValueError("成本系数必须是数字")
    if f < COST_FACTOR_MIN or f > COST_FACTOR_MAX:
        raise ValueError("成本系数必须在 0 到 1 之间")
    return round(f, 2)


WEEKDAY_CN = ["一", "二", "三", "四", "五", "六", "日"]


# ---------------- 时间窗口 ----------------
def last_complete_week(today=None):
    """返回最近一个完整周的 (周一, 周日)。今天为周一/周二时也指向上一周。"""
    today = today or date.today()
    if isinstance(today, str):
        today = date.fromisoformat(today)
    this_monday = today - timedelta(days=today.weekday())
    monday = this_monday - timedelta(days=7)
    return monday, monday + timedelta(days=6)


def week_days(monday):
    """给定周一，返回该周 7 个 date 对象。"""
    return [monday + timedelta(days=i) for i in range(7)]


def allowed_dates(today=None, conn=None):
    """可补录日期：上一周整周 + 本周一至今天（更早不允许补录）。

    每项含 date / week_start / week_label / label / is_workday（按工作日历判断），
    供前端生成有限下拉与默认展开的填报日期。
    """
    today = today or date.today()
    if isinstance(today, str):
        today = date.fromisoformat(today)
    last_monday, _ = last_complete_week(today)
    this_monday = today - timedelta(days=today.weekday())
    cal = work_calendar_map(conn) if conn is not None else {}

    out = []

    def add(d, week_start, week_label):
        wd = WEEKDAY_CN[d.weekday()]
        out.append({
            "date": d.isoformat(),
            "week_start": week_start.isoformat(),
            "week_label": week_label,
            "weekday": wd,
            "is_workday": _calendar_workday(d, cal),
            "label": f"{week_label}{wd} {d.isoformat()}",
        })

    # 倒序：今天 → 本周一 → 上周日 → … → 上周一
    d = today
    while d >= this_monday:
        add(d, this_monday, "本周")
        d -= timedelta(days=1)
    d = last_monday + timedelta(days=6)
    while d >= last_monday:
        add(d, last_monday, "上周")
        d -= timedelta(days=1)
    return out


def is_date_allowed(work_date, today=None):
    """提交范围校验：上周一 ~ 今天（含）。"""
    d = date.fromisoformat(work_date) if isinstance(work_date, str) else work_date
    today = today or date.today()
    if isinstance(today, str):
        today = date.fromisoformat(today)
    lower, _ = last_complete_week(today)
    return lower <= d <= today


def parse_week_start(week_start, today=None):
    """week_start 为空则取最近完整周，否则解析 YYYY-MM-DD 并归一到所在周一。"""
    if not week_start:
        return last_complete_week(today)[0]
    d = date.fromisoformat(week_start)
    return d - timedelta(days=d.weekday())


# ---------------- 权限 ----------------
# role 字段可含多个角色（逗号分隔），例如 "leader,manager"；三个管理权限都没有即 staff。
PERMISSIONS = {
    "submit_report":   (ROLE_STAFF, ROLE_LEADER, ROLE_MANAGER, ROLE_ADMIN),
    "edit_tree":       (ROLE_LEADER, ROLE_MANAGER, ROLE_ADMIN),  # Leader/Manager/Admin 均可管项目
    "view_summary":    (ROLE_STAFF, ROLE_LEADER, ROLE_MANAGER, ROLE_ADMIN),  # 所有人可看，范围见 summary_visible_ids
    "export_summary":  (ROLE_MANAGER, ROLE_ADMIN),
    "manage_user":     (ROLE_MANAGER, ROLE_ADMIN),  # 用户管理（含角色与汇报关系）
    "manage_calendar": (ROLE_MANAGER, ROLE_ADMIN),  # 工作日历维护（放假/调休上班）
    "manage_leader":   (ROLE_MANAGER, ROLE_ADMIN),  # 兼容旧调用名
    "manage_employee": (ROLE_ADMIN,),
    "view_missing":    (ROLE_LEADER, ROLE_MANAGER, ROLE_ADMIN),  # Staff 无缺失/提醒功能
    "view_reports":    (ROLE_LEADER, ROLE_MANAGER, ROLE_ADMIN),  # 统计报表 Leader/经理/Admin
}


def roles_of(role):
    """把 role 字段解析为角色集合，兼容逗号分隔的多角色与旧的单角色。"""
    if isinstance(role, (set, list, tuple)):
        parts = {str(x).strip() for x in role if str(x).strip()}
    elif role:
        parts = {p.strip() for p in str(role).split(",") if p.strip()}
    else:
        parts = set()
    parts = {p for p in parts if p in db.ROLES}
    if not parts:
        return {ROLE_STAFF}
    # staff 与管理角色互斥：含任一管理角色时去掉 staff
    if parts - {ROLE_STAFF}:
        parts.discard(ROLE_STAFF)
    return parts


def can(role, action):
    roles = roles_of(role) if isinstance(role, str) else set(role or [])
    return bool(roles & set(PERMISSIONS.get(action, ())))


def highest_role(role):
    """多角色时取最高权限角色，用于展示与范围判定。"""
    roles = roles_of(role)
    for r in (ROLE_ADMIN, ROLE_MANAGER, ROLE_LEADER, ROLE_STAFF):
        if r in roles:
            return r
    return ROLE_STAFF


# ---------------- 员工 ----------------
def list_employees(conn, active_only=True, include_deleted=False):
    sql = ("SELECT e.id, e.emp_no, e.name, e.role, e.leader_id, e.status, e.active, e.wecom_id, "
           "e.cost_factor, "
           "(SELECT COUNT(*) FROM employees sub WHERE sub.leader_id = e.id) AS subordinate_count, "
           "l.name AS leader_name FROM employees e "
           "LEFT JOIN employees l ON e.leader_id = l.id")
    filters = []
    if not include_deleted:
        filters.append("e.deleted_at IS NULL")
    if active_only:
        filters.append("e.active = 1")
    if filters:
        sql += " WHERE " + " AND ".join(filters)
    sql += " ORDER BY e.emp_no"
    return [dict(r) for r in conn.execute(sql).fetchall()]


def get_employee(conn, employee_id):
    r = conn.execute("SELECT * FROM employees WHERE id = ?", (employee_id,)).fetchone()
    return dict(r) if r else None


def update_employee(conn, employee_id, roles, leader_id=None, status=None, cost_factor=None):
    """更新员工角色（多角色）、汇报 Leader、在职状态与成本系数。"""
    emp = get_employee(conn, employee_id)
    if not emp or emp["deleted_at"]:
        raise ValueError("员工不存在")

    role_set = roles_of(roles)
    role_str = ",".join(r for r in (ROLE_ADMIN, ROLE_MANAGER, ROLE_LEADER) if r in role_set)
    if not role_str:
        role_str = ROLE_STAFF

    # 成本系数：显式传入优先；未传时若角色变化且原系数仍是旧角色默认值，则跟随新角色
    current_factor = float(emp.get("cost_factor") or 0)
    if cost_factor is None:
        old_default = default_cost_factor(emp["role"])
        new_default = default_cost_factor(role_str)
        if (abs(current_factor - old_default) < 1e-9
                and abs(new_default - old_default) > 1e-9):
            final_factor = new_default
        else:
            final_factor = normalize_cost_factor(current_factor)
    else:
        final_factor = normalize_cost_factor(cost_factor)

    if status is None:
        final_status = normalize_status(emp.get("status") or
                                       (STATUS_ACTIVE if emp["active"] else STATUS_RESIGNED))
    else:
        final_status = normalize_status(status)
    final_active = 1 if final_status == STATUS_ACTIVE else 0

    if leader_id in ("", None, "null", "None"):
        final_leader = None
    else:
        try:
            final_leader = int(leader_id)
        except (TypeError, ValueError):
            raise ValueError("汇报 Leader 无效")
        if final_leader == int(employee_id):
            raise ValueError("员工不能汇报给自己")
        leader = get_employee(conn, final_leader)
        if not leader or leader["deleted_at"]:
            raise ValueError("汇报 Leader 不存在")

    # 在职 → 休假/离职：该用户不再适合作为汇报对象，清空其直接下属的 Leader 字段
    cleared = []
    if final_active == 0 and emp["active"] == 1:
        cleared = [dict(r) for r in conn.execute(
            "SELECT id, emp_no, name FROM employees WHERE leader_id = ? ORDER BY emp_no",
            (int(employee_id),)).fetchall()]
        if cleared:
            conn.execute("UPDATE employees SET leader_id = NULL WHERE leader_id = ?",
                         (int(employee_id),))

    updated = conn.execute(
        "UPDATE employees SET role = ?, leader_id = ?, status = ?, active = ?, "
        "cost_factor = ? WHERE id = ? AND deleted_at IS NULL",
        (role_str, final_leader, final_status, final_active, final_factor, int(employee_id)),
    )
    if not updated.rowcount:
        conn.rollback()
        raise ValueError("员工不存在")
    conn.commit()
    result = get_employee(conn, employee_id)
    result["cleared_subordinates"] = cleared
    return result


def update_employee_role(conn, employee_id, role):
    """兼容旧接口：仅设置单角色。"""
    employee = get_employee(conn, employee_id)
    if not employee:
        raise ValueError("员工不存在")
    return update_employee(conn, employee_id, role, employee["leader_id"])


def delete_employee(conn, employee_id):
    """移除员工账号，保留关联的工时和提醒记录。由调用方管理事务。"""
    employee = get_employee(conn, employee_id)
    if not employee:
        raise ValueError("员工不存在")
    if can(employee["role"], "manage_employee"):
        raise ValueError("管理员账号不能删除")
    if employee["deleted_at"]:
        return
    conn.execute(
        "UPDATE employees SET active = 0, status = 'resigned', leader_id = NULL, "
        "deleted_at = datetime('now') WHERE id = ?", (employee_id,),
    )
    conn.execute("UPDATE employees SET leader_id = NULL WHERE leader_id = ?", (employee_id,))


# ---------------- 工作日历 ----------------
# 只存例外：holiday=放假（工作日变休息），workday=调休上班（周末变工作日）；其余按周一~周五默认
CAL_HOLIDAY = "holiday"
CAL_WORKDAY = "workday"


def work_calendar_map(conn):
    """{date_str: kind} 的工作日历例外覆盖表。"""
    return {r["date"]: r["kind"] for r in conn.execute("SELECT date, kind FROM work_calendar")}


def _calendar_workday(d, cal):
    """d 是否工作日：日历例外优先，否则周一~周五默认上班。"""
    ds = d.isoformat()
    if ds in cal:
        return cal[ds] == CAL_WORKDAY
    return d.weekday() < 5


def is_workday(conn, d):
    if isinstance(d, str):
        d = date.fromisoformat(d)
    return _calendar_workday(d, work_calendar_map(conn))


def list_calendar(conn):
    rows = conn.execute("SELECT date, kind FROM work_calendar ORDER BY date").fetchall()
    return [{"date": r["date"], "kind": r["kind"]} for r in rows]


def set_calendar_day(conn, day, kind):
    """维护一个日历例外：工作日只能设为放假，周末只能设为调休上班。"""
    try:
        d = date.fromisoformat(str(day))
    except (TypeError, ValueError):
        raise ValueError("日期格式无效，应为 YYYY-MM-DD")
    if kind not in (CAL_HOLIDAY, CAL_WORKDAY):
        raise ValueError("日期类型无效")
    is_weekend = d.weekday() >= 5
    if is_weekend and kind == CAL_HOLIDAY:
        raise ValueError("周末本来就是休息日，无需设为放假")
    if not is_weekend and kind == CAL_WORKDAY:
        raise ValueError("工作日本来就是上班日，无需设为调休上班")
    conn.execute(
        "INSERT INTO work_calendar(date, kind) VALUES (?, ?) "
        "ON CONFLICT(date) DO UPDATE SET kind = excluded.kind",
        (d.isoformat(), kind),
    )
    conn.commit()


def clear_calendar_day(conn, day):
    try:
        d = date.fromisoformat(str(day))
    except (TypeError, ValueError):
        raise ValueError("日期格式无效，应为 YYYY-MM-DD")
    conn.execute("DELETE FROM work_calendar WHERE date = ?", (d.isoformat(),))
    conn.commit()


# ---------------- 缺失/提醒可见范围 ----------------
def admin_employee_ids(conn):
    """所有带 admin 角色的员工 id（含已删除历史账号）：admin 不参与任何统计口径。"""
    return {r["id"] for r in conn.execute("SELECT id, role FROM employees")
            if ROLE_ADMIN in roles_of(r["role"])}


def scope_employee_ids(conn, viewer):
    """返回查看者在缺失/提醒页面可见的员工 id 集合。

    Admin：所有在职用户；Manager：所有在职非 Admin 用户（普通员工 + Leader + 其他 Manager）；
    Leader：leader_id 指向本人的在职用户；Staff：空集合（无此功能）。
    离职 / 休假用户（active=0）一律跳过，不进入缺失与提醒；admin 账号在任何口径下都不列入。
    """
    vroles = roles_of(viewer["role"] if isinstance(viewer, dict) else viewer)
    admins = admin_employee_ids(conn)
    if ROLE_ADMIN in vroles:
        return {r["id"] for r in conn.execute(
            "SELECT id FROM employees WHERE active = 1").fetchall()} - admins
    if ROLE_MANAGER in vroles:
        all_emps = conn.execute("SELECT id, role FROM employees WHERE active = 1").fetchall()
        return {r["id"] for r in all_emps if ROLE_ADMIN not in roles_of(r["role"])}
    if ROLE_LEADER in vroles:
        vid = viewer["id"] if isinstance(viewer, dict) else None
        if vid is None:
            return set()
        return {r["id"] for r in conn.execute(
            "SELECT id FROM employees WHERE leader_id = ? AND active = 1", (vid,)).fetchall()
        } - admins
    return set()


def summary_visible_ids(conn, viewer):
    """周报汇总可见范围：Manager/Admin 全部（None）；Leader 本人 + 直接下属；Staff 仅本人。"""
    vroles = roles_of(viewer["role"] if isinstance(viewer, dict) else viewer)
    if ROLE_ADMIN in vroles or ROLE_MANAGER in vroles:
        return None
    vid = viewer["id"] if isinstance(viewer, dict) else None
    if vid is None:
        return set()
    ids = {vid}
    if ROLE_LEADER in vroles:
        ids |= {r["id"] for r in conn.execute(
            "SELECT id FROM employees WHERE leader_id = ?", (vid,)).fetchall()}
    return ids


# ---------------- 项目树 ----------------
def list_nodes(conn):
    return db.all_nodes(conn)


def add_node(conn, parent_id, name):
    if not name or not name.strip():
        raise ValueError("项目名称不能为空")
    is_leaf = 1  # 新增默认叶子，后续加子节点时自动改
    max_order = conn.execute(
        "SELECT COALESCE(MAX(sort_order), -1) FROM project_nodes WHERE parent_id IS ?",
        (parent_id,),
    ).fetchone()[0]
    cur = conn.execute(
        "INSERT INTO project_nodes(parent_id, name, sort_order, is_leaf) VALUES (?,?,?,?)",
        (parent_id, name.strip(), max_order + 1, is_leaf),
    )
    if parent_id is not None:
        conn.execute("UPDATE project_nodes SET is_leaf = 0 WHERE id = ?", (parent_id,))
    conn.commit()
    return cur.lastrowid


def rename_node(conn, node_id, name):
    if not name or not name.strip():
        raise ValueError("项目名称不能为空")
    conn.execute("UPDATE project_nodes SET name = ? WHERE id = ?", (name.strip(), node_id))
    conn.commit()


def move_node(conn, node_id, new_parent_id):
    if node_id == new_parent_id:
        raise ValueError("不能把节点移到自己下面")
    if new_parent_id is not None:
        ids = descendant_ids(conn, node_id)
        if new_parent_id in ids:
            raise ValueError("不能把节点移到自己的子孙下面")
    conn.execute("UPDATE project_nodes SET parent_id = ? WHERE id = ?",
                 (new_parent_id, node_id))
    if new_parent_id is not None:
        conn.execute("UPDATE project_nodes SET is_leaf = 0 WHERE id = ?", (new_parent_id,))
    conn.commit()


def delete_node(conn, node_id):
    kids = conn.execute(
        "SELECT COUNT(*) FROM project_nodes WHERE parent_id = ?", (node_id,)
    ).fetchone()[0]
    if kids:
        raise ValueError("该节点下有子节点，请先删除子节点")
    used = conn.execute(
        "SELECT COUNT(*) FROM work_records WHERE node_id = ?", (node_id,)
    ).fetchone()[0]
    if used:
        # 历史记录靠 project_path 快照保留，物理删除节点会导致外键约束失败
        # 这里采用逻辑删除：改名加后缀 + 移出树（parent_id = -1 不存在）
        conn.execute("UPDATE project_nodes SET parent_id = -1, name = name || '(已删除)' "
                     "WHERE id = ?", (node_id,))
    else:
        conn.execute("DELETE FROM project_nodes WHERE id = ?", (node_id,))
    conn.commit()


# ---------------- 日报提交 ----------------
def records_for_day(conn, employee_id, work_date):
    rows = conn.execute(
        """SELECT r.*, e.name AS employee_name FROM work_records r
           JOIN employees e ON e.id = r.employee_id
           WHERE r.employee_id = ? AND r.work_date = ?
           ORDER BY r.id""",
        (employee_id, work_date),
    ).fetchall()
    return [dict(r) for r in rows]


def records_for_range(conn, employee_id, date_from, date_to):
    """按日期区间查询记录，按日期 + 提交顺序排列。"""
    rows = conn.execute(
        """SELECT r.*, e.name AS employee_name FROM work_records r
           JOIN employees e ON e.id = r.employee_id
           WHERE r.employee_id = ? AND r.work_date >= ? AND r.work_date <= ?
           ORDER BY r.work_date, r.id""",
        (employee_id, date_from, date_to),
    ).fetchall()
    return [dict(r) for r in rows]


def day_hours(conn, employee_id, work_date, node_ids=None):
    """当日总工时；node_ids 不为空时只统计这些节点（分支口径）。"""
    sql = "SELECT COALESCE(SUM(hours), 0) FROM work_records WHERE employee_id = ? AND work_date = ?"
    args = [employee_id, work_date]
    if node_ids:
        ph = ",".join("?" for _ in node_ids)
        sql += f" AND node_id IN ({ph})"
        args.extend(node_ids)
    return conn.execute(sql, args).fetchone()[0]


def submit_record(conn, employee_id, work_date, node_id, description, hours,
                  work_type="work", overtime_ok=False):
    """新增一条工作记录，返回提示信息（工时不足/超标需确认）。"""
    with conn:
        return _insert_record(conn, employee_id, work_date, node_id, description,
                              hours, work_type, overtime_ok)


def _insert_record(conn, employee_id, work_date, node_id, description, hours,
                   work_type, overtime_ok, defer_overtime=False):
    emp = get_employee(conn, employee_id)
    if not emp or not emp["active"]:
        raise ValueError("员工不存在或已停用")

    node = conn.execute("SELECT * FROM project_nodes WHERE id = ?", (node_id,)).fetchone()
    if not node:
        raise ValueError("工作项目不存在")

    description = (description or "").strip()
    if not description:
        raise ValueError("工作描述为必填项")

    try:
        hours = float(hours)
    except (TypeError, ValueError):
        raise ValueError("工时必须是数字")
    # 允许 0 小时：请假等特殊内容可由员工填 0，仍算「当天已提交」
    # 这样 0h 会进工时异表（-8h）而不是被误判为缺失
    if not math.isfinite(hours) or hours < 0 or hours > 24:
        raise ValueError("工时必须在 0~24 之间")

    if work_type not in ("work", "leave"):
        raise ValueError("工作类型只能是 work 或 leave")

    d = date.fromisoformat(work_date)
    if not is_date_allowed(d):
        raise ValueError("只能补录本周及上一周的记录，更早日期不可补录")

    path = node_path(conn, node_id)
    before = day_hours(conn, employee_id, work_date)
    after = before + hours

    if after > STANDARD_HOURS and not (overtime_ok or defer_overtime):
        return {
            "saved": False,
            "need_confirm": True,
            "message": f"当日累计 {after:g}h 已超过 {STANDARD_HOURS:g}h，请确认后提交",
            "day_total": after,
        }

    conn.execute(
        """INSERT INTO work_records
           (employee_id, work_date, node_id, project_path, description, hours, work_type, overtime_ok)
           VALUES (?,?,?,?,?,?,?,?)""",
        (employee_id, work_date, node_id, path, description, hours, work_type,
         1 if overtime_ok else 0),
    )
    if after < STANDARD_HOURS and _calendar_workday(d, work_calendar_map(conn)):
        msg = f"已保存。当日累计 {after:g}h，不足 {STANDARD_HOURS:g}h"
    elif after > STANDARD_HOURS:
        msg = f"已保存。当日累计 {after:g}h（已确认超时）"
    else:
        msg = f"已保存。当日累计 {after:g}h"
    return {"saved": True, "need_confirm": False, "message": msg, "day_total": after}


def _sync_records(conn, employee_id, days, records, overtime_ok=False, delete_ids=None,
                  scope="所选周", confirm_label="本周"):
    """按差异同步 days 日期集合内的工作记录。

    records 中带 id 的行更新本人已有记录、不带 id 的行新增；delete_ids 为要移除的本人
    记录 id；未改动的行跳过。任一受影响日期累计超 8h 且未确认时返回 need_confirm，
    不写入任何数据。
    """
    if not isinstance(records, list):
        raise ValueError("工作记录格式无效")
    try:
        delete_ids = [int(x) for x in (delete_ids or [])]
    except (TypeError, ValueError):
        raise ValueError("要删除的记录无效")
    if not records and not delete_ids:
        raise ValueError("请至少填写一条工作记录")

    emp = get_employee(conn, employee_id)
    if not emp or not emp["active"]:
        raise ValueError("员工不存在或已停用")

    # 可填报日期内本人的已有记录，是更新/删除的合法对象集合
    ph = ",".join("?" for _ in days)
    existing = {r["id"]: dict(r) for r in conn.execute(
        f"SELECT * FROM work_records WHERE employee_id = ? AND work_date IN ({ph})",
        (employee_id, *sorted(days))).fetchall()}

    updates, inserts, seen = [], [], set()
    for row in records:
        if not isinstance(row, dict) or not isinstance(row.get("date"), str):
            raise ValueError("工作记录缺少有效日期")
        day = row["date"]
        if day not in days:
            raise ValueError(f"{day} 不在可填报日期内")
        description = row.get("description")
        if not isinstance(description, str) or not description.strip():
            raise ValueError(f"{day} 工作描述为必填项")
        try:
            node_id = int(row.get("node_id"))
        except (TypeError, ValueError):
            raise ValueError(f"{day} 请选择工作项目")
        if not conn.execute("SELECT 1 FROM project_nodes WHERE id = ?", (node_id,)).fetchone():
            raise ValueError(f"{day} 工作项目不存在")
        try:
            hours = float(row.get("hours"))
        except (TypeError, ValueError):
            raise ValueError(f"{day} 工时必须是数字")
        if not math.isfinite(hours) or hours < 0 or hours > 24:
            raise ValueError(f"{day} 工时必须在 0~24 之间")
        rid = row.get("id")
        if rid in (None, ""):
            inserts.append((day, node_id, description.strip(), hours))
            continue
        try:
            rid = int(rid)
        except (TypeError, ValueError):
            raise ValueError(f"{day} 记录 id 无效")
        if rid not in existing:
            raise ValueError(f"{day} 要修改的记录不存在或不属于{scope}")
        if rid in seen:
            raise ValueError(f"{day} 同一条记录不能重复提交")
        seen.add(rid)
        ex = existing[rid]
        if (ex["work_date"] == day and ex["node_id"] == node_id
                and ex["description"] == description.strip()
                and abs(ex["hours"] - hours) < 1e-9):
            continue  # 未改动的行不参与保存，也不触发超时确认
        updates.append((rid, day, node_id, description.strip(), hours))

    for rid in delete_ids:
        if rid not in existing:
            raise ValueError(f"要删除的记录不存在或不属于{scope}")
        if rid in seen:
            raise ValueError("同一条记录不能既修改又删除")

    # 预演改动后的每日工时：未动的保留，更新剔除旧值，再叠加更新/新增
    totals, counts = {}, {}

    def add_total(day, hours):
        totals[day] = totals.get(day, 0) + hours
        counts[day] = counts.get(day, 0) + 1

    skip = set(delete_ids) | {u[0] for u in updates}
    for rid, rec in existing.items():
        if rid not in skip:
            add_total(rec["work_date"], rec["hours"])
    for rid, day, node_id, description, hours in updates:
        add_total(day, hours)
    for day, node_id, description, hours in inserts:
        add_total(day, hours)

    affected = {existing[rid]["work_date"] for rid in delete_ids}
    for rid, day, *_ in updates:
        affected.add(day)
        affected.add(existing[rid]["work_date"])
    for day, *_ in inserts:
        affected.add(day)

    # 只对本次改动涉及的日期做超时确认，已确认过的旧记录不重复拦截
    overtime = [f"{day} {totals[day]:g}h" for day in sorted(affected)
                if totals.get(day, 0) > STANDARD_HOURS]
    if overtime and not overtime_ok:
        return {
            "need_confirm": True,
            "message": f"以下日期累计超过 {STANDARD_HOURS:g}h："
                       f"{'、'.join(overtime)}。确认提交{confirm_label}记录？",
        }

    flag = 1 if overtime_ok else 0
    with conn:
        conn.execute("BEGIN IMMEDIATE")
        for rid in delete_ids:
            conn.execute("DELETE FROM work_records WHERE id = ? AND employee_id = ?",
                         (rid, employee_id))
        for rid, day, node_id, description, hours in updates:
            conn.execute(
                """UPDATE work_records SET work_date=?, node_id=?, project_path=?,
                   description=?, hours=?, overtime_ok=? WHERE id=? AND employee_id=?""",
                (day, node_id, node_path(conn, node_id), description, hours, flag,
                 rid, employee_id))
        for day, node_id, description, hours in inserts:
            conn.execute(
                """INSERT INTO work_records
                   (employee_id, work_date, node_id, project_path, description, hours,
                    work_type, overtime_ok) VALUES (?,?,?,?,?,?,?,?)""",
                (employee_id, day, node_id, node_path(conn, node_id), description,
                 hours, "work", flag))

    parts = []
    if updates:
        parts.append(f"更新 {len(updates)} 条")
    if inserts:
        parts.append(f"新增 {len(inserts)} 条")
    if delete_ids:
        parts.append(f"删除 {len(delete_ids)} 条")
    message = "已保存：" + ("、".join(parts) if parts else "无变更")
    short = sum(1 for day in affected
                if counts.get(day, 0) and totals[day] < STANDARD_HOURS
                and _calendar_workday(date.fromisoformat(day), work_calendar_map(conn)))
    if short:
        message += f"。其中 {short} 天累计不足 {STANDARD_HOURS:g}h"
    return {"saved": True, "message": message}


def submit_week(conn, employee_id, week_start, records, overtime_ok=False, delete_ids=None):
    """保存所选周的工作记录（按差异同步，见 _sync_records）。"""
    days = {item["date"] for item in allowed_dates(conn=conn) if item["week_start"] == week_start}
    if not days:
        raise ValueError("请选择本周或上周")
    return _sync_records(conn, employee_id, days, records, overtime_ok, delete_ids,
                         scope="所选周", confirm_label="本周")


def update_record(conn, record_id, employee_id, work_date, node_id, description,
                  hours, overtime_ok=False):
    """修改已有工作记录，仅允许编辑本人记录；返回与 submit_record 一致的提示结构。"""
    row = conn.execute("SELECT * FROM work_records WHERE id = ?", (record_id,)).fetchone()
    if not row:
        raise ValueError("记录不存在")
    if row["employee_id"] != int(employee_id):
        raise ValueError("只能编辑自己的记录")

    emp = get_employee(conn, employee_id)
    if not emp or not emp["active"]:
        raise ValueError("员工不存在或已停用")

    node = conn.execute("SELECT id FROM project_nodes WHERE id = ?", (node_id,)).fetchone()
    if not node:
        raise ValueError("工作项目不存在")

    description = (description or "").strip()
    if not description:
        raise ValueError("工作描述为必填项")

    try:
        hours = float(hours)
    except (TypeError, ValueError):
        raise ValueError("工时必须是数字")
    if hours < 0 or hours > 24:
        raise ValueError("工时必须在 0~24 之间")

    d = date.fromisoformat(work_date)
    if not is_date_allowed(d):
        raise ValueError("只能补录本周及上一周的记录，更早日期不可补录")

    path = node_path(conn, node_id)
    # 计算目标日累计时先扣掉本记录原来的工时
    before = day_hours(conn, employee_id, work_date)
    if row["work_date"] == work_date:
        before -= row["hours"]
    after = before + hours

    if after > STANDARD_HOURS and not overtime_ok:
        return {
            "saved": False,
            "need_confirm": True,
            "message": f"修改后当日累计 {after:g}h 已超过 {STANDARD_HOURS:g}h，请确认后保存",
            "day_total": after,
        }

    conn.execute(
        """UPDATE work_records
           SET work_date=?, node_id=?, project_path=?, description=?, hours=?, overtime_ok=?
           WHERE id=?""",
        (work_date, node_id, path, description, hours, 1 if overtime_ok else 0, record_id),
    )
    conn.commit()

    if after < STANDARD_HOURS and _calendar_workday(date.fromisoformat(work_date), work_calendar_map(conn)):
        msg = f"已保存。当日累计 {after:g}h，不足 {STANDARD_HOURS:g}h"
    elif after > STANDARD_HOURS:
        msg = f"已保存。当日累计 {after:g}h（已确认超时）"
    else:
        msg = f"已保存。当日累计 {after:g}h"
    return {"saved": True, "need_confirm": False, "message": msg, "day_total": after}


def delete_record(conn, record_id, employee_id=None):
    sql = "DELETE FROM work_records WHERE id = ?"
    args = [record_id]
    if employee_id is not None:
        sql += " AND employee_id = ?"
        args.append(employee_id)
    conn.execute(sql, args)
    conn.commit()


# ---------------- 缺失扫描 ----------------
def missing_report(conn, week_start=None, today=None, viewer=None):
    """返回 {week_start, week_end, items:[...]}。
    viewer 不为空时，仅返回其可见范围内的员工缺失信息。"""
    monday = parse_week_start(week_start, today)
    sunday = monday + timedelta(days=6)
    cal = work_calendar_map(conn)
    days = [d.isoformat() for d in week_days(monday) if _calendar_workday(d, cal)]

    employees = list_employees(conn)
    admins = admin_employee_ids(conn)
    employees = [e for e in employees if e["id"] not in admins]
    if viewer is not None:
        scope = scope_employee_ids(conn, viewer)
        employees = [e for e in employees if e["id"] in scope]
    rows = conn.execute(
        """SELECT DISTINCT employee_id, work_date FROM work_records
           WHERE work_date >= ? AND work_date <= ?""",
        (days[0] if days else monday.isoformat(),
         days[-1] if days else sunday.isoformat()),
    ).fetchall() if days else []
    submitted = {(r["employee_id"], r["work_date"]) for r in rows}

    items = []
    for emp in employees:
        missing = [d for d in days if (emp["id"], d) not in submitted]
        items.append({
            "employee_id": emp["id"],
            "emp_no": emp["emp_no"],
            "name": emp["name"],
            "role": emp["role"],
            "missing_dates": missing,
            "missing_count": len(missing),
        })
    items.sort(key=lambda x: (x["missing_count"] == 0, x["emp_no"]))
    return {
        "week_start": monday.isoformat(),
        "week_end": sunday.isoformat(),
        "items": items,
    }


def log_reminders(conn, week_start, employee_ids):
    """记录提醒发送；离职/休假用户自动跳过，返回实际条数。"""
    monday = parse_week_start(week_start)
    ids = list(dict.fromkeys(int(x) for x in employee_ids))
    if not ids:
        return 0
    placeholders = ",".join("?" for _ in ids)
    active_ids = {r["id"] for r in conn.execute(
        "SELECT id FROM employees WHERE active = 1 AND id IN (%s)" % placeholders,
        ids).fetchall()}
    for eid in ids:
        if eid not in active_ids:
            continue
        conn.execute(
            "INSERT INTO reminders(week_start, employee_id, missing_dates) VALUES (?,?,?)",
            (monday.isoformat(), eid, "[]"),
        )
    conn.commit()
    return len(active_ids)


# ---------------- 汇总数据 ----------------
def weekly_summary(conn, branch_node_id=None, week_start=None, today=None, employee_ids=None):
    """
    返回结构化汇总：
      days: [{date, employees:[{employee_id, emp_no, name, delta, groups:[{path, records:[...]}]}]}]
            delta 仅选中分支时给出，否则为 None：
            周一~周五 = 当日分支内工时 − 8h；周六日 = 当日分支内工时（全部算 +xh）
      anomalies: [{date, items:[{employee_id, emp_no, name, delta}]}]  # 底部异表，只含工作日：
            选分支：当天不在所选分支的人（有提交→−分支外工时，0h 提交如 0h 请假→−8h；
            在职且无提交→−8h）；全部分支：当天无任何提交的在职成员→−8h；Admin 账号不列
      employee_ids: None 表示不限（Manager/Admin）；否则只含这些员工的正文与异表
    """
    scope_ids = None if employee_ids is None else {int(x) for x in employee_ids}
    monday = parse_week_start(week_start, today)
    sunday = monday + timedelta(days=6)
    days = week_days(monday)
    date_from, date_to = days[0].isoformat(), days[-1].isoformat()
    cal = work_calendar_map(conn)

    if branch_node_id:
        node_ids = descendant_ids(conn, int(branch_node_id))
        branch = conn.execute(
            "SELECT * FROM project_nodes WHERE id = ?", (int(branch_node_id),)
        ).fetchone()
        branch_name = branch["name"] if branch else "全部"
    else:
        node_ids = None
        branch_name = "全部"

    sql = (
        "SELECT r.*, e.emp_no, e.name AS employee_name "
        "FROM work_records r JOIN employees e ON e.id = r.employee_id "
        "WHERE r.work_date >= ? AND r.work_date <= ?"
    )
    args = [date_from, date_to]
    # admin 账号不参与统计：其提交记录一律不进入周报正文与异表
    admins = admin_employee_ids(conn)
    if admins:
        ph = ",".join("?" for _ in admins)
        sql += f" AND r.employee_id NOT IN ({ph})"
        args.extend(sorted(admins))
    if node_ids:
        ph = ",".join("?" for _ in node_ids)
        sql += f" AND r.node_id IN ({ph})"
        args.extend(node_ids)
    if scope_ids is not None:
        if not scope_ids:
            sql = None  # 空范围直接没有记录
        else:
            ph = ",".join("?" for _ in sorted(scope_ids))
            sql += f" AND r.employee_id IN ({ph})"
            args.extend(sorted(scope_ids))
    if sql is None:
        rows = []
    else:
        sql += " ORDER BY r.work_date, e.emp_no, r.id"
        rows = conn.execute(sql, args).fetchall()

    # 按 日期 -> 员工 -> 项目路径 分组
    day_map = {}
    for r in rows:
        d = r["work_date"]
        eid = r["employee_id"]
        if d not in day_map:
            day_map[d] = {}
        if eid not in day_map[d]:
            day_map[d][eid] = {
                "employee_id": eid,
                "emp_no": r["emp_no"],
                "name": r["employee_name"],
                "groups": {},
            }
        groups = day_map[d][eid]["groups"]
        path = r["project_path"]
        if path not in groups:
            groups[path] = []
        groups[path].append({
            "description": r["description"],
            "hours": r["hours"],
            "work_type": r["work_type"],
        })

    # 树序索引：让 A./B. 按项目树中的顺序排列
    tree_order = {n["path"]: i for i, n in enumerate(db.all_nodes(conn))}
    prefix = branch_name + "/" if branch_node_id else ""

    out_days = []
    for d in days:
        ds = d.isoformat()
        employees = []
        for eid in sorted(day_map.get(ds, {}), key=lambda k: day_map[ds][k]["emp_no"]):
            e = day_map[ds][eid]
            groups = []
            for path in sorted(e["groups"], key=lambda p: tree_order.get(p, 9999)):
                display = path[len(prefix):] if prefix and path.startswith(prefix) else path
                groups.append({"path": display, "records": e["groups"][path]})
            day_hours = sum(rec["hours"] for recs in e["groups"].values() for rec in recs)
            if node_ids:
                # 非工作日（周末/放假）工作全部算加班 +xh；工作日与 8h 判差
                delta = day_hours if not _calendar_workday(d, cal) else day_hours - STANDARD_HOURS
                delta = round(delta, 2)
            else:
                delta = None
            employees.append({
                "employee_id": eid,
                "emp_no": e["emp_no"],
                "name": e["name"],
                "delta": delta,
                "groups": groups,
            })
        out_days.append({"date": ds, "employees": employees})

    # 底部异表（按日期）：工作日（含调休）才统计，周末/放假不判缺失
    # 选分支：当天不在该分支的人（有提交但都在分支外 → −当天全部工时；0h 提交如 0h 请假 → −8h；
    #         在职且当天无任何提交 → −8h）
    # 全部分支：只列当天没有任何提交的在职成员（→ −8h），保证没填周报的人也能在汇总里看到
    # Admin 账号不列（管理用户不参与填报考核）
    anomalies = []
    submitted = conn.execute(
        "SELECT employee_id, work_date, SUM(hours) AS h FROM work_records "
        "WHERE work_date >= ? AND work_date <= ? GROUP BY employee_id, work_date",
        (date_from, date_to),
    ).fetchall()
    # rows 已限定在分支内，直接得到「当天在分支里有记录」的员工-日期
    branch_pairs = {(r["employee_id"], r["work_date"]) for r in rows}
    total_day = {(r["employee_id"], r["work_date"]): (r["h"] or 0) for r in submitted}
    active_ids = {e["id"] for e in list_employees(conn)}
    # 历史汇总不受在职状态影响：离职/休假员工的历史提交照常列入
    employees_by_id = {e["id"]: e for e in list_employees(conn, active_only=False,
                                                         include_deleted=True)}
    admin_ids = admins
    pool_ids = (active_ids | {eid for eid, _ in total_day}) & set(employees_by_id)
    pool = sorted((employees_by_id[i] for i in pool_ids - admin_ids),
                  key=lambda e: e["emp_no"])
    if scope_ids is not None:
        pool = [e for e in pool if e["id"] in scope_ids]
    for d in days:
        if not _calendar_workday(d, cal):
            continue
        ds = d.isoformat()
        items = []
        for emp in pool:
            eid = emp["id"]
            if node_ids:
                if (eid, ds) in branch_pairs:
                    continue  # 当天在分支内，已在正文中显示
                if (eid, ds) in total_day:
                    # 当天有提交但都不在分支内 → −分支外工时；0h 提交（如 0h 请假）按整天不在分支计
                    delta = round(-total_day[(eid, ds)], 2)
                    if abs(delta) <= 1e-6:
                        delta = -STANDARD_HOURS
                elif eid in active_ids:
                    delta = -STANDARD_HOURS
                else:
                    continue  # 非在职且当天无提交，不提示缺失
            else:
                # 全部分支：当天有提交就不列；在职且当天无任何提交 → −8h
                if (eid, ds) in total_day or eid not in active_ids:
                    continue
                delta = -STANDARD_HOURS
            items.append({
                "employee_id": eid,
                "emp_no": emp["emp_no"],
                "name": emp["name"],
                "delta": delta,
            })
        if items:
            anomalies.append({"date": ds, "items": items})

    return {
        "branch_name": branch_name,
        "week_start": monday.isoformat(),
        "week_end": sunday.isoformat(),
        "days": out_days,
        "anomalies": anomalies,
    }


# ---------------- 统计报表 ----------------
def _optional_date(value, label):
    if value in (None, "", "null"):
        return None
    try:
        return date.fromisoformat(str(value)).isoformat()
    except (TypeError, ValueError):
        raise ValueError(f"{label}日期格式无效，应为 YYYY-MM-DD")


def _date_clause(date_from, date_to):
    """生成可选的日期过滤 SQL 片段与参数；两个日期都可留空表示不限。"""
    df, dt = _optional_date(date_from, "开始"), _optional_date(date_to, "结束")
    if df and dt and df > dt:
        raise ValueError("开始日期不能晚于结束日期")
    parts, args = [], []
    if df:
        parts.append("work_date >= ?")
        args.append(df)
    if dt:
        parts.append("work_date <= ?")
        args.append(dt)
    return (" AND " + " AND ".join(parts) if parts else ""), args, df, dt


def project_hours_tree(conn, branch_node_id=None, date_from=None, date_to=None,
                       use_cost=False):
    """按项目分支结构统计工时。

    每个节点给出 direct_hours（直接挂在该节点上的工时）与 total_hours（含全部子孙的累计工时）。
    父节点累计 = 自身直接工时 + 各子节点累计。日期范围留空表示不限。
    use_cost=True 时，每条工时先乘以对应员工的成本系数再汇总（折算工时）。
    """
    nodes = db.all_nodes(conn)
    branch_name = "全部项目"
    if branch_node_id not in (None, "", "null"):
        bid = int(branch_node_id)
        row = conn.execute("SELECT name FROM project_nodes WHERE id = ?", (bid,)).fetchone()
        if not row:
            raise ValueError("项目分支不存在")
        branch_name = row["name"]
        scope = descendant_ids(conn, bid)
        nodes = [n for n in nodes if n["id"] in scope]

    where, where_args, df, dt = _date_clause(date_from, date_to)
    ids = [n["id"] for n in nodes]
    direct = {i: 0.0 for i in ids}
    if ids:
        ph = ",".join("?" for _ in ids)
        expr = ("COALESCE(SUM(r.hours * COALESCE(e.cost_factor, 1)), 0)"
                if use_cost else "COALESCE(SUM(r.hours), 0)")
        # admin 账号不参与统计
        admins = admin_employee_ids(conn)
        admin_clause, admin_args = "", []
        if admins:
            admin_clause = f" AND r.employee_id NOT IN ({','.join('?' for _ in admins)})"
            admin_args = sorted(admins)
        sql = (f"SELECT r.node_id, {expr} AS h FROM work_records r "
               f"LEFT JOIN employees e ON e.id = r.employee_id "
               f"WHERE r.node_id IN ({ph}){where}{admin_clause} GROUP BY r.node_id")
        for r in conn.execute(sql, ids + where_args + admin_args):
            direct[r["node_id"]] = round(r["h"] or 0, 2)

    idset = set(ids)
    children = {}
    for n in nodes:
        children.setdefault(n["parent_id"], []).append(n)

    totals = {}

    def walk(n):
        kid_trees = [walk(c) for c in children.get(n["id"], []) if c["id"] in idset]
        total = round(direct[n["id"]] + sum(k["total_hours"] for k in kid_trees), 2)
        totals[n["id"]] = total
        return {
            "id": n["id"], "name": n["name"], "path": n["path"], "depth": n["depth"],
            "direct_hours": direct[n["id"]], "total_hours": total, "children": kid_trees,
        }

    roots = [n for n in nodes if n["parent_id"] not in idset]
    tree = [walk(n) for n in roots]
    flat = [{
        "id": n["id"], "name": n["name"], "path": n["path"], "depth": n["depth"],
        "direct_hours": direct[n["id"]], "total_hours": totals[n["id"]],
    } for n in nodes]

    return {
        "branch_name": branch_name,
        "date_from": df, "date_to": dt,
        "use_cost": bool(use_cost),
        "tree": tree, "items": flat,
        # 只累加根节点，避免父子树重复计入
        "total_hours": round(sum(x["total_hours"] for x in tree), 2),
    }


def period_series(conn, node_id, period="day", date_from=None, date_to=None,
                  include_desc=True, use_cost=False):
    """单个项目（可含子树）按天/周/月/年聚合的工时变化序列。

    use_cost=True 时每条记录先按员工成本系数折算再分桶汇总。
    """
    nid = int(node_id)
    node = conn.execute("SELECT name FROM project_nodes WHERE id = ?", (nid,)).fetchone()
    if not node:
        raise ValueError("项目不存在")
    if period not in ("day", "week", "month", "year"):
        raise ValueError("周期只能是 day / week / month / year")

    ids = list(descendant_ids(conn, nid)) if include_desc else [nid]
    where, where_args, df, dt = _date_clause(date_from, date_to)
    ph = ",".join("?" for _ in ids)
    expr = "r.hours * COALESCE(e.cost_factor, 1)" if use_cost else "r.hours"
    # admin 账号不参与统计
    admins = admin_employee_ids(conn)
    admin_clause, admin_args = "", []
    if admins:
        admin_clause = f" AND r.employee_id NOT IN ({','.join('?' for _ in admins)})"
        admin_args = sorted(admins)
    rows = conn.execute(
        f"SELECT r.work_date, {expr} AS h FROM work_records r "
        f"LEFT JOIN employees e ON e.id = r.employee_id "
        f"WHERE r.node_id IN ({ph}){where}{admin_clause}",
        ids + where_args + admin_args,
    ).fetchall()

    buckets = {}
    for r in rows:
        d = date.fromisoformat(r["work_date"])
        if period == "day":
            key = d.isoformat()
        elif period == "week":
            key = (d - timedelta(days=d.weekday())).isoformat()
        elif period == "month":
            key = d.strftime("%Y-%m")
        else:
            key = d.strftime("%Y")
        buckets[key] = buckets.get(key, 0) + (r["h"] or 0)

    series = [{"key": k, "hours": round(v, 2)} for k, v in sorted(buckets.items())]
    return {
        "node_id": nid, "node_name": node["name"], "period": period,
        "include_desc": bool(include_desc), "use_cost": bool(use_cost),
        "date_from": df, "date_to": dt,
        "series": series,
        "total_hours": round(sum(x["hours"] for x in series), 2),
    }


def employee_project_hours(conn, employee_id, date_from=None, date_to=None):
    """单名员工在各项目上的累计工时（按 project_path 快照分组，项目改名/删除不污染历史）。
    """
    emp = get_employee(conn, employee_id)
    if not emp or emp["deleted_at"]:
        raise ValueError("员工不存在")
    where, where_args, df, dt = _date_clause(date_from, date_to)
    rows = conn.execute(
        "SELECT project_path, SUM(hours) AS hours, COUNT(*) AS record_count, "
        "MIN(work_date) AS first_date, MAX(work_date) AS last_date "
        "FROM work_records WHERE employee_id = ?" + where +
        " GROUP BY project_path ORDER BY hours DESC, project_path",
        [employee_id] + where_args,
    ).fetchall()
    items = [{
        "project_path": r["project_path"],
        "hours": round(r["hours"] or 0, 2),
        "record_count": r["record_count"],
        "first_date": r["first_date"], "last_date": r["last_date"],
    } for r in rows]
    return {
        "employee": {"id": emp["id"], "emp_no": emp["emp_no"], "name": emp["name"]},
        "date_from": df, "date_to": dt,
        "items": items,
        "total_hours": round(sum(x["hours"] for x in items), 2),
    }


def employee_records(conn, employee_id, date_from=None, date_to=None):
    """单名员工的逐条工时记录（按日期 + 提交顺序），供用户管理页按天查看详细工作。"""
    emp = get_employee(conn, employee_id)
    if not emp or emp["deleted_at"]:
        raise ValueError("员工不存在")
    where, where_args, df, dt = _date_clause(date_from, date_to)
    rows = conn.execute(
        "SELECT id, work_date, project_path, description, hours, work_type "
        "FROM work_records WHERE employee_id = ?" + where +
        " ORDER BY work_date, id",
        [employee_id] + where_args,
    ).fetchall()
    records = [dict(r) for r in rows]
    return {
        "employee": {"id": emp["id"], "emp_no": emp["emp_no"], "name": emp["name"]},
        "date_from": df, "date_to": dt,
        "records": records,
        "total_hours": round(sum(r["hours"] for r in records), 2),
    }


# ---------------- 季度汇总（按项目分组，不按日期） ----------------
def parse_quarter(quarter):
    """解析 '2026Q4' → (start_date, end_date, '2026 Q4')，按自然季度。"""
    s = str(quarter or "").strip().upper()
    try:
        y_s, q_s = s.split("Q")
        year, q = int(y_s), int(q_s)
    except ValueError:
        raise ValueError("季度格式应为 YYYYQn，如 2026Q4")
    if q not in (1, 2, 3, 4) or not 2000 <= year <= 2100:
        raise ValueError("季度超出范围: %s" % quarter)
    start_month = (q - 1) * 3 + 1
    start = date(year, start_month, 1)
    next_q = date(year + (start_month > 9 and 1 or 0), (start_month + 2) % 12 + 1, 1)
    return start, next_q - timedelta(days=1), f"{year} Q{q}"


def _split_desc_lines(description):
    """把描述按换行拆成非空行（与导出器的 desc_lines 一致）。"""
    if description is None:
        return []
    text = str(description).replace("\r\n", "\n").replace("\r", "\n")
    return [line.strip() for line in text.split("\n") if line.strip()]


def quarter_summary(conn, branch_node_id=None, quarter=None, employee_ids=None):
    """整季度汇总，按项目分组（不按日期）：项目 → 员工 → 描述行。

    projects: [{path, employees: [{employee_id, emp_no, name, items: [行]}]}]
    employee_ids: None 表示不限（Manager/Admin）；否则只含这些员工。
    """
    start, end, label = parse_quarter(quarter)
    date_from, date_to = start.isoformat(), end.isoformat()
    scope_ids = None if employee_ids is None else {int(x) for x in employee_ids}

    if branch_node_id:
        node_ids = descendant_ids(conn, int(branch_node_id))
        branch = conn.execute(
            "SELECT * FROM project_nodes WHERE id = ?", (int(branch_node_id),)
        ).fetchone()
        branch_name = branch["name"] if branch else "全部"
    else:
        node_ids = None
        branch_name = "全部"

    sql = ("SELECT r.employee_id, r.project_path, r.description, e.emp_no, e.name AS employee_name "
           "FROM work_records r JOIN employees e ON e.id = r.employee_id "
           "WHERE r.work_date >= ? AND r.work_date <= ?")
    args = [date_from, date_to]
    if node_ids:
        ph = ",".join("?" for _ in node_ids)
        sql += f" AND r.node_id IN ({ph})"
        args.extend(node_ids)
    if scope_ids is not None:
        if not scope_ids:
            return {"branch_name": branch_name, "quarter": label,
                    "date_from": date_from, "date_to": date_to, "projects": []}
        ph = ",".join("?" for _ in scope_ids)
        sql += f" AND r.employee_id IN ({ph})"
        args.extend(sorted(scope_ids))
    sql += " ORDER BY r.work_date, e.emp_no, r.id"
    rows = conn.execute(sql, args).fetchall()

    by_project = {}
    for r in rows:
        lines = _split_desc_lines(r["description"])
        if not lines:
            continue
        project = by_project.setdefault(r["project_path"], {})
        emp = project.setdefault(r["employee_id"], {
            "employee_id": r["employee_id"], "emp_no": r["emp_no"],
            "name": r["employee_name"], "items": [],
        })
        emp["items"].extend(lines)

    tree_order = {n["path"]: i for i, n in enumerate(db.all_nodes(conn))}
    prefix = branch_name + "/" if branch_node_id else ""
    projects = []
    for path in sorted(by_project, key=lambda p: (tree_order.get(p, 9999), p)):
        display = path[len(prefix):] if prefix and path.startswith(prefix) else path
        employees = [by_project[path][eid]
                     for eid in sorted(by_project[path], key=lambda k: by_project[path][k]["emp_no"])]
        projects.append({"path": display, "employees": employees})

    return {"branch_name": branch_name, "quarter": label,
            "date_from": date_from, "date_to": date_to, "projects": projects}
