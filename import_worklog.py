"""工作记录导入脚本 —— 把 agent 产出的 JSON 工作文档导入 TimeKeeper。

用法:
  python import_worklog.py list-projects          # 每行一个叶子项目路径（agent 选项目用）
  python import_worklog.py list-employees         # 在职员工：编号 + 姓名
  python import_worklog.py import worklog.json [--employee 姓名或编号] [--dry-run] [--db 路径]

文档格式（employee 可省略，命令行 --employee 优先）:
  {
    "employee": "张彤",
    "records": [
      {"date": "2026-12-22", "project": "牧野/WCS/WCS后端",
       "description": "完善账号系统\n补充删除账号功能", "hours": null}
    ]
  }

规则:
  * project 必须精确等于项目树里的叶子路径（list-projects 的输出），否则整份文档拒绝导入；
  * hours 省略或 null → 按 0 入库，之后在「每周填报」人工补工时
    （注意网页只能改上一周/本周的日期，更早的日期需导入时就给实数）；
  * 同一员工+日期+节点+描述 完全相同视为重复，自动跳过，可反复导入；
  * 直接写数据库，不受「只能填上周+本周」的补录限制。
"""
import argparse
import json
import os
import re
import sqlite3
import sys
from datetime import date

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import db
import service

DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")


def open_conn(db_path=None):
    if db_path:
        conn = sqlite3.connect(db_path)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys = ON")
        return conn
    return db.connect()


def leaf_nodes(conn):
    """叶子节点（没有子节点）列表：{id, path}，按树序。"""
    nodes = db.all_nodes(conn)
    parents = {n["parent_id"] for n in nodes if n["parent_id"] is not None}
    return [{"id": n["id"], "path": n["path"]} for n in nodes if n["id"] not in parents]


def resolve_employee(conn, key):
    """按员工编号或姓名匹配在职员工；找不到或有歧义时报错。"""
    key = str(key).strip()
    rows = conn.execute(
        "SELECT id, emp_no, name, role FROM employees "
        "WHERE status = 'active' AND deleted_at IS NULL ORDER BY emp_no"
    ).fetchall()
    found = [r for r in rows if r["name"] == key]
    if not found and key.isdigit():
        found = [r for r in rows if r["emp_no"] == int(key)]
    if len(found) == 1:
        return found[0]
    if len(found) > 1:
        raise ValueError(f"员工「{key}」有重名（编号 {', '.join(str(r['emp_no']) for r in found)}），请改用员工编号")
    names = "、".join(f"{r['emp_no']}.{r['name']}" for r in rows)
    raise ValueError(f"找不到在职员工「{key}」，可选：{names}")


def resolve_node(conn, path):
    """把 'A/B/C' 路径解析为叶子节点；不存在或不是叶子时报错。"""
    norm = "/".join(seg.strip() for seg in str(path).strip().strip("/").split("/"))
    leaves = leaf_nodes(conn)
    for n in leaves:
        if n["path"] == norm:
            return n
    all_paths = [n["path"] for n in db.all_nodes(conn)]
    if norm in all_paths:
        raise ValueError(f"项目「{norm}」是分支节点不是叶子节点，请选到最末级")
    raise ValueError(f"项目路径「{norm}」不存在，请用 `list-projects` 的输出原样填写")


def _parse_hours(value, where):
    if value is None or value == "":
        return None
    try:
        hours = float(value)
    except (TypeError, ValueError):
        raise ValueError(f"{where}: hours 必须是数字或 null")
    if hours < 0 or hours > 24:
        raise ValueError(f"{where}: hours 必须在 0~24 之间")
    return hours


def import_records(conn, doc, employee_key=None, dry_run=False):
    """校验并导入文档，返回 {employee, inserted, skipped, records, warnings}。

    任何一条校验失败都整份拒绝（抛 ValueError），不会半截入库。
    """
    if not isinstance(doc, dict):
        raise ValueError("文档顶层必须是 JSON 对象")
    key = employee_key or doc.get("employee")
    if not key:
        raise ValueError("未指定员工：在文档里写 employee 或命令行传 --employee")
    employee = resolve_employee(conn, key)

    items = doc.get("records")
    if not isinstance(items, list) or not items:
        raise ValueError("文档 records 必须是非空数组")

    errors, parsed = [], []
    for idx, rec in enumerate(items, start=1):
        where = f"第 {idx} 条"
        if not isinstance(rec, dict):
            errors.append(f"{where}: 必须是对象")
            continue
        day = rec.get("date")
        if not isinstance(day, str) or not DATE_RE.match(day):
            errors.append(f"{where}: date 必须是 YYYY-MM-DD，当前 {day!r}")
            day = None
        else:
            try:
                date.fromisoformat(day)
            except ValueError:
                errors.append(f"{where}: date {day!r} 不是合法日期")
                day = None
        node = None
        try:
            node = resolve_node(conn, rec.get("project", ""))
        except ValueError as e:
            errors.append(f"{where}: {e}")
        description = str(rec.get("description") or "").strip()
        if not description:
            errors.append(f"{where}: description 不能为空")
        hours = None
        try:
            hours = _parse_hours(rec.get("hours"), where)
        except ValueError as e:
            errors.append(str(e))
        if day and node and description:
            parsed.append({"date": day, "node": node, "project": node["path"],
                           "description": description, "hours": hours})
    if errors:
        raise ValueError("\n".join(errors))

    editable = {d["date"] for d in service.allowed_dates(conn=conn)}
    warnings = []
    to_insert = []
    for rec in parsed:
        dup = conn.execute(
            "SELECT id FROM work_records WHERE employee_id = ? AND work_date = ? "
            "AND node_id = ? AND description = ?",
            (employee["id"], rec["date"], rec["node"]["id"], rec["description"]),
        ).fetchone()
        if dup:
            rec["action"] = "skipped"
            continue
        rec["action"] = "insert"
        rec["stored_hours"] = rec["hours"] if rec["hours"] is not None else 0.0
        if rec["hours"] is None and rec["date"] not in editable:
            warnings.append(f"{rec['date']} 不在「上周/本周」可补填范围内，0h 导入后无法在网页里改工时")
        to_insert.append(rec)

    if to_insert and not dry_run:
        with conn:
            for rec in to_insert:
                snap = db.record_snapshot(conn, employee["id"], rec["node"]["id"], rec["date"])
                conn.execute(
                    "INSERT INTO work_records (employee_id, work_date, node_id, project_path, "
                    "description, hours, work_type, overtime_ok, "
                    "snap_emp_owner, snap_cost_factor, snap_node_owner, snap_is_muye, snap_hour_price) "
                    "VALUES (?,?,?,?,?,?,'work',0,?,?,?,?,?)",
                    (employee["id"], rec["date"], rec["node"]["id"], rec["project"],
                     rec["description"], rec["stored_hours"],
                     snap["snap_emp_owner"], snap["snap_cost_factor"], snap["snap_node_owner"],
                     snap["snap_is_muye"], snap["snap_hour_price"]),
                )
    return {
        "employee": f"{employee['emp_no']}.{employee['name']}",
        "inserted": len(to_insert),
        "skipped": len(parsed) - len(to_insert),
        "records": parsed,
        "warnings": warnings,
        "dry_run": dry_run,
    }


def _print_result(result):
    verb = "将导入" if result["dry_run"] else "已导入"
    print(f"员工: {result['employee']}")
    print(f"{verb} {result['inserted']} 条，跳过重复 {result['skipped']} 条")
    for rec in result["records"]:
        hours = "待补工时" if rec["hours"] is None else f"{rec['hours']:g}h"
        mark = "跳过(重复)" if rec["action"] == "skipped" else ("预览" if result["dry_run"] else "新增")
        print(f"  [{mark}] {rec['date']}  {rec['project']}  {hours}  {rec['description']}")
    for w in result["warnings"]:
        print(f"提示: {w}")


def main(argv=None):
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
    parser = argparse.ArgumentParser(description="TimeKeeper 工作记录导入")
    sub = parser.add_subparsers(dest="cmd", required=True)
    sub.add_parser("list-projects", help="列出可选叶子项目路径")
    sub.add_parser("list-employees", help="列出在职员工")
    p_imp = sub.add_parser("import", help="导入 JSON 工作文档")
    p_imp.add_argument("file", help="工作文档 JSON 路径")
    p_imp.add_argument("--employee", help="员工姓名或编号（覆盖文档里的 employee）")
    p_imp.add_argument("--dry-run", action="store_true", help="只校验并预览，不写库")
    p_imp.add_argument("--db", help="指定 SQLite 文件（默认 data/timekeeper.db）")
    args = parser.parse_args(argv)

    conn = open_conn(getattr(args, "db", None))
    try:
        if args.cmd == "list-projects":
            for n in leaf_nodes(conn):
                print(n["path"])
            return 0
        if args.cmd == "list-employees":
            rows = conn.execute(
                "SELECT emp_no, name, role FROM employees WHERE status = 'active' "
                "AND deleted_at IS NULL ORDER BY emp_no"
            ).fetchall()
            for r in rows:
                print(f"{r['emp_no']}.{r['name']}\t{r['role']}")
            return 0
        with open(args.file, "r", encoding="utf-8") as f:
            doc = json.load(f)
        result = import_records(conn, doc, employee_key=args.employee, dry_run=args.dry_run)
        _print_result(result)
        return 0
    except (ValueError, OSError, json.JSONDecodeError) as e:
        print(f"导入失败: {e}", file=sys.stderr)
        return 1
    finally:
        conn.close()


if __name__ == "__main__":
    sys.exit(main())
