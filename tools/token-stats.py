#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Pi Token 用量统计

扫描 Pi 的 sessions 目录，从每条 assistant 消息的 usage 字段累计 token 消耗。

用法:
    python token-stats.py                # 总览 + 按会话
    python token-stats.py --models       # 附：按模型汇总
    python token-stats.py --days         # 附：按日期汇总
    python token-stats.py --all          # 全部表格
    python token-stats.py --dedup        # 去重（fork 复制产生的重复消息）
    python token-stats.py --since 2026-12-02
    python token-stats.py --today
    python token-stats.py --session 01a22ff1
    python token-stats.py --dir "D:/其他/sessions"
"""
from __future__ import annotations

import argparse
import json
import os
import sys
from collections import defaultdict

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")


def default_sessions_dir() -> str:
    agent_dir = os.environ.get("PI_CODING_AGENT_DIR") or os.path.expanduser(
        os.path.join("~", ".pi", "agent")
    )
    return os.path.join(agent_dir, "sessions")


def human(n: int) -> str:
    return f"{n:,}"


def fmt_bytes(n: int) -> str:
    for unit in ("B", "KB", "MB", "GB"):
        if n < 1024:
            return f"{n:.0f}{unit}" if unit == "B" else f"{n:.1f}{unit}"
        n /= 1024
    return f"{n:.1f}TB"


def iter_session_files(root: str, session_filter: str | None):
    if not os.path.isdir(root):
        return
    for dir_name in sorted(os.listdir(root)):
        dir_path = os.path.join(root, dir_name)
        if not os.path.isdir(dir_path):
            continue
        for fname in sorted(os.listdir(dir_path)):
            if not fname.endswith(".jsonl"):
                continue
            if session_filter and session_filter not in fname:
                continue
            yield dir_name, fname, os.path.join(dir_path, fname)


def parse_records(root: str, session_filter: str | None):
    """返回 (records, stats) —— records 是每条 assistant 消息的用量。"""
    records = []
    stats = defaultdict(int)

    for dir_name, fname, path in iter_session_files(root, session_filter):
        stats["files"] += 1
        stats["bytes"] += os.path.getsize(path)
        sess_title = ""
        sess_id = fname.split("_", 1)[-1].rsplit(".", 1)[0] if "_" in fname else fname

        try:
            fh = open(path, encoding="utf-8", errors="replace")
        except OSError:
            stats["unreadable"] += 1
            continue

        with fh:
            for line in fh:
                line = line.strip()
                if not line:
                    continue
                try:
                    d = json.loads(line)
                except json.JSONDecodeError:
                    stats["bad_lines"] += 1
                    continue

                # 会话标题（可选，用于显示）
                if d.get("type") == "session" and not sess_title:
                    sess_title = d.get("name") or ""

                if d.get("type") != "message":
                    continue
                msg = d.get("message") or {}
                if msg.get("role") != "assistant":
                    continue
                usage = msg.get("usage")
                if not usage:
                    continue

                inp = int(usage.get("input") or 0)
                out = int(usage.get("output") or 0)
                cr = int(usage.get("cacheRead") or 0)
                cw = int(usage.get("cacheWrite") or 0)
                reasoning = int(usage.get("reasoning") or 0)

                records.append(
                    {
                        "msg_id": d.get("id") or "",
                        "session": sess_id,
                        "session_dir": dir_name,
                        "session_title": sess_title,
                        "ts": d.get("timestamp") or msg.get("timestamp") or "",
                        "provider": msg.get("provider") or "?",
                        "model": msg.get("model") or "?",
                        "input": inp,
                        "output": out,
                        "cacheRead": cr,
                        "cacheWrite": cw,
                        "reasoning": reasoning,
                    }
                )
                stats["messages"] += 1
        stats["sessions"] += 1

    return records, stats


def dedupe(records):
    """按 message id 去重，消除 fork 复制带来的重复统计。"""
    seen = set()
    out = []
    for r in records:
        key = r["msg_id"]
        if key and key in seen:
            continue
        if key:
            seen.add(key)
        out.append(r)
    return out


def agg(records, field):
    acc = defaultdict(lambda: defaultdict(int))
    for r in records:
        k = r[field] or "?"
        a = acc[k]
        a["count"] += 1
        for f in ("input", "output", "cacheRead", "cacheWrite", "reasoning"):
            a[f] += r[f]
    return acc


def sums(records):
    t = defaultdict(int)
    for r in records:
        for f in ("input", "output", "cacheRead", "cacheWrite", "reasoning"):
            t[f] += r[f]
        t["count"] += 1
    return t


def print_banner(root, stats, n_records, deduped_count=0):
    print("=" * 78)
    print("  Pi Token 用量统计")
    print("=" * 78)
    print(f"  会话目录   {root}")
    print(f"  会话文件   {stats['sessions']} 个   占用 {fmt_bytes(stats['bytes'])}")
    print(f"  assistant 消息  {human(stats['messages'])} 条", end="")
    if deduped_count:
        print(f"   → 去重后 {human(n_records)} 条（移除 {deduped_count}）")
    else:
        print()
    if stats["bad_lines"]:
        print(f"  跳过坏行   {stats['bad_lines']} 行")
    if stats["unreadable"]:
        print(f"  无法读取   {stats['unreadable']} 个文件")
    print()


def print_total(records):
    t = sums(records)
    print("【总计】")
    print(f"  输入        {human(t['input']):>14}")
    print(f"  输出        {human(t['output']):>14}")
    print(f"  缓存读取    {human(t['cacheRead']):>14}")
    print(f"  缓存写入    {human(t['cacheWrite']):>14}")
    if t["reasoning"]:
        print(f"  推理        {human(t['reasoning']):>14}")
    print("  " + "-" * 26)
    io = t["input"] + t["output"]
    allt = io + t["cacheRead"] + t["cacheWrite"]
    print(f"  输入+输出   {human(io):>14}")
    print(f"  含缓存合计  {human(allt):>14}")
    print()
    return t


def print_table(title, acc, sort_key="input", top=None):
    rows = sorted(acc.items(), key=lambda kv: kv[1][sort_key], reverse=True)
    if top:
        rows = rows[:top]
    if not rows:
        return
    name_w = min(46, max(12, max(len(str(k)) for k, _ in rows)))
    print(f"【{title}】")
    print(f"  {'名称':<{name_w}} {'次数':>6} {'输入':>12} {'输出':>10} {'缓存读':>12}")
    print("  " + "-" * (name_w + 46))
    for name, a in rows:
        label = str(name)
        if len(label) > name_w:
            label = label[: name_w - 1] + "…"
        print(
            f"  {label:<{name_w}} {a['count']:>6} "
            f"{human(a['input']):>12} {human(a['output']):>10} {human(a['cacheRead']):>12}"
        )
    print()


def print_sessions(records):
    acc = defaultdict(lambda: defaultdict(int))
    meta = {}
    for r in records:
        k = r["session"]
        a = acc[k]
        a["count"] += 1
        for f in ("input", "output", "cacheRead", "cacheWrite", "reasoning"):
            a[f] += r[f]
        if r["ts"]:
            dt = r["ts"][:16].replace("T", " ")
            if k not in meta or dt > meta[k]:
                meta[k] = dt
        meta.setdefault("_dir_" + k, r["session_dir"])

    rows = sorted(acc.items(), key=lambda kv: kv[1]["input"] + kv[1]["output"], reverse=True)
    print("【按会话】")
    print(f"  {'会话 ID':<26} {'消息':>5} {'输入':>11} {'输出':>9} {'缓存读':>11}  最后活动")
    print("  " + "-" * 84)
    for sid, a in rows:
        io = a["input"] + a["output"]
        print(
            f"  {sid[:26]:<26} {a['count']:>5} {human(a['input']):>11} "
            f"{human(a['output']):>9} {human(a['cacheRead']):>11}  {meta.get(sid, '-')}"
        )
    print()
    print(f"  （按 输入+输出 排序，共 {len(rows)} 个会话有 token 记录）")
    print()


def print_days(records):
    acc = defaultdict(lambda: defaultdict(int))
    for r in records:
        day = (r["ts"] or "")[:10] or "(无时间戳)"
        a = acc[day]
        a["count"] += 1
        for f in ("input", "output", "cacheRead", "cacheWrite", "reasoning"):
            a[f] += r[f]
    rows = sorted(acc.items())
    print("【按日期（UTC）】")
    print(f"  {'日期':<12} {'消息':>6} {'输入':>12} {'输出':>10} {'缓存读':>12}")
    print("  " + "-" * 58)
    for day, a in rows:
        print(
            f"  {day:<12} {a['count']:>6} {human(a['input']):>12} "
            f"{human(a['output']):>10} {human(a['cacheRead']):>12}"
        )
    print()


def main(argv=None):
    ap = argparse.ArgumentParser(
        description="统计 Pi 会话的 token 用量",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=__doc__,
    )
    ap.add_argument("--dir", help="sessions 目录（默认取 PI_CODING_AGENT_DIR）")
    ap.add_argument("--session", help="只统计文件名包含该字符串的会话")
    ap.add_argument("--since", help="只统计该日期及之后（YYYY-MM-DD，UTC）")
    ap.add_argument("--dedup", action="store_true", help="按消息 id 去重（消除 fork 重复）")
    ap.add_argument("--models", action="store_true", help="显示按模型汇总")
    ap.add_argument("--providers", action="store_true", help="显示按提供方汇总")
    ap.add_argument("--days", action="store_true", help="显示按日期汇总")
    ap.add_argument("--sessions", action="store_true", help="显示按会话汇总（默认显示）")
    ap.add_argument("--all", action="store_true", help="显示所有表格")
    ap.add_argument("--today", action="store_true", help="只统计今天（本地日期，匹配 UTC 时间戳）")
    ap.add_argument("--top", type=int, default=0, help="模型表只显示前 N 条")
    args = ap.parse_args(argv)

    root = args.dir or default_sessions_dir()
    if not os.path.isdir(root):
        print(f"目录不存在: {root}", file=sys.stderr)
        return 1

    records, stats = parse_records(root, args.session)
    if args.since:
        records = [r for r in records if (r["ts"] or "")[:10] >= args.since]
    if args.today:
        import datetime

        today = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%d")
        records = [r for r in records if (r["ts"] or "")[:10] == today]
        args.days = True

    removed = 0
    if args.dedup:
        before = len(records)
        records = dedupe(records)
        removed = before - len(records)

    print_banner(root, stats, len(records), removed)

    if not records:
        print("没有找到带 usage 的 assistant 消息。")
        return 0

    print_total(records)

    show_all = args.all
    show_sessions = args.sessions or show_all or not (args.models or args.providers or args.days)
    if show_sessions:
        print_sessions(records)
    if args.providers or show_all:
        print_table("按提供方", agg(records, "provider"))
    if args.models or show_all:
        acc = defaultdict(lambda: defaultdict(int))
        for r in records:
            a = acc[f"{r['provider']}/{r['model']}"]
            a["count"] += 1
            for f in ("input", "output", "cacheRead", "cacheWrite", "reasoning"):
                a[f] += r[f]
        print_table("按模型", acc, top=args.top or None)
    if args.days or show_all:
        print_days(records)

    return 0


if __name__ == "__main__":
    sys.exit(main())