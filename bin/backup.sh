#!/usr/bin/env bash
# Arcane Reelax 数据库备份，保留 14 天
set -euo pipefail
DIR="${REELAX_BACKUP_DIR:-/var/backups/reelax}"
KEEP_DAYS="${REELAX_BACKUP_KEEP_DAYS:-14}"
mkdir -p "$DIR"
FILE="$DIR/reelax-$(date +%Y%m%d-%H%M%S).dump"
PGPASSWORD="$(sed -n 's/^DATABASE_URL=postgres:\/\/reelax:\([^@]*\)@.*/\1/p' /opt/reelax/app/.env)" \
  pg_dump -h 127.0.0.1 -U reelax -Fc -Z 6 -d reelax -f "$FILE.part"
mv "$FILE.part" "$FILE"
# 验证备份可读（只列目录，不还原）
pg_restore -l "$FILE" >/dev/null
echo "备份完成：$FILE（$(du -h "$FILE" | cut -f1)）"
find "$DIR" -name 'reelax-*.dump' -mtime +"$KEEP_DAYS" -delete
