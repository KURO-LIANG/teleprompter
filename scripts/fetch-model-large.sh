#!/usr/bin/env bash
# ── 下载 190MB 大模型档（语音跟随 4b 阶段）──────────────────────────────────
# 目标模型：sherpa-onnx-streaming-zipformer-bilingual-zh-en-2023-02-20（int8 全量化，
# Apache-2.0），中英双语流式 transducer，与现有 small 档（…-small-…-2023-02-16）
# 同为 cjkchar 建模单元，tokens.txt 完全一致（同为 56317 字节）。
#
# 产物落位 public/wasm/models-large/，文件名归一化为与 small 档相同的
# encoder.int8.onnx / decoder.int8.onnx / joiner.int8.onnx / tokens.txt，
# asr-worker.js 的 recognizer 配置因此对两档完全同构（只换目录）。
#
# 特性：
#   - 已完整下载的文件（目标名存在）自动跳过，可重复执行
#   - 断点续传：.part 临时文件 + curl -C -，中断后重跑继续
#   - 直连失败自动回退代理 https://127.0.0.1:7890
#   - 完成后打印大小清单
#
# 预期大小（HuggingFace resolve 清单 2026-12-13 核实）：
#   encoder 181,895,032 / decoder 13,091,040 / joiner 3,228,404 / tokens 56,317
#   合计 ≈ 189.1MB
set -euo pipefail

REPO_URL="https://huggingface.co/csukuangfj/sherpa-onnx-streaming-zipformer-bilingual-zh-en-2023-02-20/resolve/main"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
DEST_DIR="$SCRIPT_DIR/../public/wasm/models-large"
PROXY="http://127.0.0.1:7890"

# 源文件名（HF 仓库实际清单，勿凭记忆改名） → 落盘文件名（与 small 档契约一致）
declare -a SRC=(
  "encoder-epoch-99-avg-1.int8.onnx"
  "decoder-epoch-99-avg-1.int8.onnx"
  "joiner-epoch-99-avg-1.int8.onnx"
  "tokens.txt"
)
declare -a DST=(
  "encoder.int8.onnx"
  "decoder.int8.onnx"
  "joiner.int8.onnx"
  "tokens.txt"
)

mkdir -p "$DEST_DIR"

fetch_one() {
  local src="$1" tmp="$2"
  # 直连（-C - 续传；-f HTTP 错误码非 0；--retry 网络抖动重试）
  if curl -fL --retry 3 --connect-timeout 20 -C - -o "$tmp" "$REPO_URL/$src"; then
    return 0
  fi
  echo "[fetch-model-large] 直连失败，回退代理 $PROXY ..."
  https_proxy="$PROXY" http_proxy="$PROXY" \
    curl -fL --retry 3 --connect-timeout 20 -C - -o "$tmp" "$REPO_URL/$src"
}

for i in "${!SRC[@]}"; do
  src="${SRC[$i]}"
  dst="$DEST_DIR/${DST[$i]}"
  if [ -f "$dst" ]; then
    echo "[fetch-model-large] 已存在，跳过: ${DST[$i]}"
    continue
  fi
  tmp="$dst.part"
  echo "[fetch-model-large] 下载 $src → ${dst#$PWD/}"
  fetch_one "$src" "$tmp"
  # 完整下载后才改名，避免半截文件被当成完整模型
  mv "$tmp" "$dst"
done

echo
echo "── 模型档清单（public/wasm/models-large/）──"
total=0
for f in encoder.int8.onnx decoder.int8.onnx joiner.int8.onnx tokens.txt; do
  p="$DEST_DIR/$f"
  if [ -f "$p" ]; then
    bytes=$(stat -f%z "$p" 2>/dev/null || stat -c%s "$p")
    mb=$(awk "BEGIN{printf \"%.1f\", $bytes/1048576}")
    printf "  %-22s %10s bytes  (%s MB)\n" "$f" "$bytes" "$mb"
    total=$((total + bytes))
  else
    printf "  %-22s 缺失\n" "$f"
  fi
done
tmb=$(awk "BEGIN{printf \"%.1f\", $total/1048576}")
echo "  合计: $total bytes ($tmb MB)"
