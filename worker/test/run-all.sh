#!/usr/bin/env bash
# test/run-all.sh — รันชุดทดสอบทั้งหมดของ ORDIVERITH (universal — ไม่ผูกเวอร์ชัน)
#   ใช้: bash test/run-all.sh
#   ออกแบบ: ทุกชุดต้องผ่าน 100% ก่อน deploy เสมอ (กติกา UAQW — Completed เมื่อ Verified)
cd "$(dirname "$0")/.."
PASS=0; FAIL=0; FAILED_FILES=""
for t in test/*.test.mjs test/suites/*.test.mjs; do
  out=$(node "$t" 2>&1); code=$?
  tail=$(echo "$out" | tail -1)
  if [ $code -eq 0 ]; then
    PASS=$((PASS+1))
    echo "✓ $t — $tail"
  else
    FAIL=$((FAIL+1)); FAILED_FILES="$FAILED_FILES $t"
    echo "✗ $t — $tail"
    echo "$out" | grep -m3 "Error\|❌\|✗" | sed 's/^/    /'
  fi
done
echo ""
echo "═══ สรุป: ผ่าน $PASS ชุด · พัง $FAIL ชุด ═══"
[ $FAIL -gt 0 ] && { echo "พัง:$FAILED_FILES"; exit 1; }
echo "✓ พร้อม deploy"
