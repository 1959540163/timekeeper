"""
TimeKeeper 导出生成器

格式规则：
  牧野工作汇总
  2026-12-7
  1.孙威
  \tA.上位机/MuyeCPS技术支持
  \t\ti.小吴：诊断现场中断状态任务重启上位机丢失问题
  \t\tii.何继帆：分析现场网络配置问题，澄清倍福西门子系统连接等
  \tB.上位机/MuyeCPS-V8：双横刀导出G代码处理Z2转刀指令
  4.彭帆（-4h）  MES/MES：排产模块优化
  未参与项目工作人员列表
  2026-12-7
  5.张彤

补充规则（2026-12-08）：
  * 工作描述含换行时，每个非空行成为一条独立内容，汇总中按顺序编号 i. ii. iii. …
    只有一行时不加编号。
  * 某员工当日只有一条内容时，与该员工的编号姓名写在同一行，中间空 2 格。
  * 选中分支时，姓名后用括号标注当日差额：周一~周五 = 分支内工时 − 8h（正好 8h 不标），
    周六日工作全部算 +xh（没做不显示）；anomaly_mode=abs 时括号改为当日范围内实际工时。
    底部「未参与项目工作人员列表」只含周一~周五，按日期只列姓名（不显示工时）：
    当天在所选范围内无任何记录的人（非在职且当天无提交不列，Admin 账号不列）。
    选「全部分支」时不显示姓名旁差额，底部只列当天没有任何提交的在职成员。
"""
from datetime import date

ROMAN = ["i", "ii", "iii", "iv", "v", "vi", "vii", "viii", "ix", "x",
         "xi", "xii", "xiii", "xiv", "xv", "xvi", "xvii", "xviii", "xix", "xx"]


def fmt_date(d):
    """YYYY-M-D，不补零，与需求示例一致。"""
    if isinstance(d, date):
        return f"{d.year}-{d.month}-{d.day}"
    s = str(d)
    y, m, day = s.split("-")
    return f"{int(y)}-{int(m)}-{int(day)}"


def roman(n):
    """1 -> i, 2 -> ii ... 超过 20 用数字。"""
    if 1 <= n <= len(ROMAN):
        return ROMAN[n - 1]
    return str(n)


def letter(n):
    """1 -> A, 2 -> B ... 26 以后用 AA/AB。"""
    s = ""
    while n > 0:
        n, rem = divmod(n - 1, 26)
        s = chr(65 + rem) + s
    return s


def fmt_delta(value):
    """工时偏差：-3h / +1h / -2.5h；0 不输出。"""
    v = round(float(value), 2)
    if abs(v) < 1e-6:
        return "0h"
    if abs(v - int(v)) < 1e-6:
        return f"{int(v):+d}h"
    sign = "+" if v > 0 else "-"
    return f"{sign}{abs(v):g}h"


def fmt_hours(value):
    """实际工时显示：2h / 2.5h / 0h（不带正负号）。"""
    v = round(float(value), 2)
    if abs(v - int(v)) < 1e-6:
        return f"{int(v)}h"
    return f"{v:g}h"


def fmt_name_delta(delta):
    """姓名旁括号差额：无差额或未选分支时为空。"""
    if delta is None:
        return ""
    v = round(float(delta), 2)
    if abs(v) < 1e-6:
        return ""
    return f"（{fmt_delta(v)}）"


def fmt_name_hours(emp):
    """实际工时模式的姓名旁括号：显示当日范围内实际工时，如（4h）。
    正好 8h（delta=0）或未选范围（delta 为 None）不标，与差值模式同一显示规则。"""
    delta = emp.get("delta")
    if delta is None:
        return ""
    if abs(round(float(delta), 2)) < 1e-6:
        return ""
    return f"（{fmt_hours(emp.get('hours', 0))}）"


def desc_lines(description):
    """把一条工作描述按换行拆成内容行，去掉空行与首尾空白。"""
    if description is None:
        return []
    text = str(description).replace("\r\n", "\n").replace("\r", "\n")
    return [line.strip() for line in text.split("\n") if line.strip()]


def flatten_groups(groups):
    """把项目分组展平为 [(path, [内容行, ...]), ...]，空组丢弃。"""
    out = []
    for group in groups or []:
        items = []
        for rec in group.get("records", []):
            items.extend(desc_lines(rec.get("description")))
        if items:
            out.append((group["path"], items))
    return out


def export_text(summary):
    """把 weekly_summary() 的结构化数据渲染为需求格式的文本。"""
    branch = summary.get("branch_name") or "全部"
    absolute = summary.get("anomaly_mode") == "abs"
    lines = [f"{branch}工作汇总"]

    for day in summary.get("days", []):
        active = []
        for emp in day.get("employees", []):
            groups = flatten_groups(emp.get("groups"))
            if groups:
                active.append((emp, groups))
        if not active:
            continue

        lines.append(fmt_date(day["date"]))
        for emp, groups in active:
            if absolute:
                who = f"{emp['emp_no']}.{emp['name']}{fmt_name_hours(emp)}"
            else:
                who = f"{emp['emp_no']}.{emp['name']}{fmt_name_delta(emp.get('delta'))}"
            # 当日只有一条内容：和编号姓名同一行，空 2 格，不加 A. 与罗马编号
            if len(groups) == 1 and len(groups[0][1]) == 1:
                path, items = groups[0]
                lines.append(f"{who}  {path}：{items[0]}")
                continue

            lines.append(who)
            for gi, (path, items) in enumerate(groups, start=1):
                prefix = f"\t{letter(gi)}.{path}"
                if len(items) == 1:
                    lines.append(f"{prefix}：{items[0]}")
                else:
                    lines.append(prefix)
                    for ri, item in enumerate(items, start=1):
                        lines.append(f"\t\t{roman(ri)}.{item}")

    anomalies = summary.get("anomalies", [])
    if anomalies:
        # 未参与项目工作人员列表：每天一行，按序号排序、逗号分隔，只列姓名（参与情况在上方正文）
        lines.append("未参与项目工作人员列表")
        for day in anomalies:
            lines.append(fmt_date(day["date"]))
            items = sorted(day["items"], key=lambda a: a["emp_no"])
            lines.append("，".join(f"{a['emp_no']}.{a['name']}" for a in items))

    return "\n".join(lines)


def export_quarter_text(summary):
    """季度汇总（按项目分组，不按日期）：项目 A./ 员工 编号姓名 / 描述 i.，不显示工时。"""
    branch = summary.get("branch_name") or "全部"
    lines = [f"{branch}工作汇总（{summary.get('quarter', '')}）"]
    for pi, proj in enumerate(summary.get("projects", []), start=1):
        lines.append(f"{letter(pi)}.{proj['path']}")
        for emp in proj["employees"]:
            lines.append(f"\t{emp['emp_no']}.{emp['name']}")
            for ri, item in enumerate(emp["items"], start=1):
                lines.append(f"\t\t{roman(ri)}.{item}")
    return "\n".join(lines)
