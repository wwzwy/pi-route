#!/usr/bin/env python3
"""额度池配置备份脚本（被 /sync-models 调用）"""
import os
import sys
import shutil
import tarfile
import glob
from datetime import datetime
from pathlib import Path

# 约定路径（可用环境变量覆盖；不存在自动跳过）
AGENT_DIR = os.environ.get("PI_CODING_AGENT_DIR", r"D:\software\pi\agent")
NEWAPI_DIR = os.environ.get("PI_NEWAPI_DIR", r"D:\manyAppdata\newapi\data")
AGENT2API_DIR = os.environ.get("PI_AGENT2API_DIR", r"D:\manyAppdata\agent2api\data")

# 备份目标（可用环境变量 PI_BACKUP_DIR 覆盖）
# 默认放在 agent 根目录下的 backup/ —— 随插件走，换电脑不依赖固定 D 盘数据目录
BACKUP_DIR = Path(os.environ.get("PI_BACKUP_DIR", str(Path(AGENT_DIR) / "backup")))

# 备份来源
SOURCES = [
    # (源路径, 备份内相对路径)
    (f"{NEWAPI_DIR}\\one-api.db", "newapi/one-api.db"),
    (f"{NEWAPI_DIR}\\one-api.db-shm", "newapi/one-api.db-shm"),
    (f"{NEWAPI_DIR}\\one-api.db-wal", "newapi/one-api.db-wal"),
    (f"{AGENT2API_DIR}", "agent2api/"),
    (f"{AGENT_DIR}\\models.json", "pi/models.json"),
    (f"{AGENT_DIR}\\router-config.json", "pi/router-config.json"),
    (f"{AGENT_DIR}\\extensions", "pi/extensions/"),
]

def backup():
    BACKUP_DIR.mkdir(parents=True, exist_ok=True)
    
    # 时间戳
    ts = datetime.now().strftime("%Y%m%d-%H%M%S")
    backup_name = f"pool-backup-{ts}"
    tmp_dir = BACKUP_DIR / backup_name
    
    # 复制到临时目录
    print(f"📦 开始备份 → {backup_name}.tar.gz")
    tmp_dir.mkdir()
    
    copied = 0
    for src_str, rel_path in SOURCES:
        src = Path(src_str)
        dst = tmp_dir / rel_path
        if not src.exists():
            print(f"  ⚠️ 跳过 {src} (不存在)")
            continue
        dst.parent.mkdir(parents=True, exist_ok=True)
        if src.is_dir():
            shutil.copytree(src, dst)
            print(f"  ✅ 目录 {rel_path}")
        else:
            shutil.copy2(src, dst)
            print(f"  ✅ 文件 {rel_path}")
        copied += 1
    
    if copied == 0:
        print("❌ 没有文件可备份")
        shutil.rmtree(tmp_dir)
        return False
    
    # 打包
    tar_path = BACKUP_DIR / f"{backup_name}.tar.gz"
    with tarfile.open(tar_path, "w:gz") as tar:
        tar.add(tmp_dir, arcname=backup_name)
    shutil.rmtree(tmp_dir)
    
    size_mb = tar_path.stat().st_size / (1024 * 1024)
    print(f"✅ 备份完成: {tar_path} ({size_mb:.1f} MB)")
    
    # 清理旧备份：只保留最新 2 个（当前 + 前一版）
    # 文件名带时间戳 pool-backup-YYYYMMDD-HHMMSS，字典序 = 时间序
    old = sorted(glob.glob(str(BACKUP_DIR / "pool-backup-*.tar.gz")))
    for p in old[:-2]:
        os.remove(p)
        print(f"  🗑️ 删除旧备份 {Path(p).name}")
    
    return True

if __name__ == "__main__":
    sys.stdout.reconfigure(encoding='utf-8')
    try:
        ok = backup()
        sys.exit(0 if ok else 1)
    except Exception as e:
        print(f"❌ 备份失败: {e}")
        import traceback
        traceback.print_exc()
        sys.exit(1)
