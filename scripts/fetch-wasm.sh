#!/usr/bin/env bash
# Fetch / build the sherpa-onnx WebAssembly (SIMD) ASR runtime and the
# streaming-zipformer small bilingual zh-en int8 model into public/wasm/.
#
# Strategy (POC 2026-12-11, task 12-10-voice-follow step 0):
#   The official sherpa-onnx releases only ship prebuilt wasm-asr bundles with
#   the 190MB LARGE bilingual model baked into a .data blob, and the HF Space
#   mirrors are clones of that same build. Neither matches our target model
#   (streaming-zipformer-small-bilingual-zh-en int8, ~50MB).
#
#   So this script builds the model-agnostic glue ourselves with the official
#   `build-wasm-simd-web.sh` flow (pinned to sherpa-onnx v1.13.7, emsdk
#   4.0.23) inside the emscripten/emsdk Docker image. That build:
#     - is MODULARIZE'd with EXPORT_NAME="SherpaOnnx" (usable in a Worker via
#       importScripts, no global-Module juggling),
#     - exports the Emscripten FS runtime method,
#     - ships WITHOUT any packed .data — model files are written into the
#       virtual FS at runtime (fetch -> Module.FS.writeFile), which gives us
#       per-file browser caching of the model (design.md §8 preference).
#
#   The model is downloaded from the official `asr-models` GitHub release and
#   stored as plain files under public/wasm/models/.
#
# Outputs (see public/wasm/README.md for the runtime contract):
#   public/wasm/sherpa-onnx-wasm-web.js      Emscripten glue (MODULARIZE)
#   public/wasm/sherpa-onnx-wasm-web.wasm    SIMD wasm binary (~10MB)
#   public/wasm/sherpa-onnx-asr.js           JS wrapper (OnlineRecognizer classes)
#   public/wasm/models/encoder.int8.onnx     ~43MB
#   public/wasm/models/decoder.int8.onnx     ~3.5MB
#   public/wasm/models/joiner.int8.onnx      ~3.2MB
#   public/wasm/models/tokens.txt            ~56KB
#
# Usage:
#   ./scripts/fetch-wasm.sh [--skip-build] [--skip-model]
#
# Requirements: docker, git, curl (or wget), tar.

set -euo pipefail

SHERPA_ONNX_VERSION="${SHERPA_ONNX_VERSION:-v1.13.7}"
EMSDK_VERSION="${EMSDK_VERSION:-4.0.23}"
MODEL_URL="${MODEL_URL:-https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-streaming-zipformer-small-bilingual-zh-en-2023-02-16.tar.bz2}"
MODEL_DIR_NAME="sherpa-onnx-streaming-zipformer-small-bilingual-zh-en-2023-02-16"
MAKE_JOBS="${MAKE_JOBS:-$(sysctl -n hw.ncpu 2>/dev/null || nproc 2>/dev/null || echo 4)}"

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT_DIR="$REPO_ROOT/public/wasm"
MODELS_DIR="$OUT_DIR/models"

SKIP_BUILD=0
SKIP_MODEL=0
for arg in "$@"; do
  case "$arg" in
    --skip-build) SKIP_BUILD=1 ;;
    --skip-model) SKIP_MODEL=1 ;;
    *) echo "Unknown argument: $arg" >&2; exit 2 ;;
  esac
done

log() { printf '\n[fetch-wasm] %s\n' "$*"; }

# Pass the host's HTTP(S) proxy into the container, translating the loopback
# host so the container reaches it via Docker Desktop's host-gateway alias.
# (Needed on networks where GitHub is only reachable through a proxy; harmless
# when no proxy is configured.)
build_proxy_args() {
  local args=() addr
  for var in HTTP_PROXY http_proxy HTTPS_PROXY https_proxy; do
    addr="${!var:-}"
    [ -z "$addr" ] && continue
    addr="${addr/127.0.0.1/host.docker.internal}"
    addr="${addr/localhost/host.docker.internal}"
    args+=(-e "$var=$addr")
  done
  if [ "${#args[@]}" -gt 0 ]; then
    printf '%s\n' "${args[@]}"
  fi
}
PROXY_ARGS=()
while IFS= read -r line; do
  [ -n "$line" ] && PROXY_ARGS+=("$line")
done < <(build_proxy_args)

# ---------------------------------------------------------------------------
# 0. Sanity checks
# ---------------------------------------------------------------------------
if ! command -v docker >/dev/null 2>&1; then
  echo "ERROR: docker is required (used to run emscripten/emsdk for the build)." >&2
  exit 1
fi
if ! docker info >/dev/null 2>&1; then
  echo "ERROR: docker daemon is not running." >&2
  exit 1
fi
if ! command -v git >/dev/null 2>&1; then
  echo "ERROR: git is required." >&2
  exit 1
fi

mkdir -p "$OUT_DIR" "$MODELS_DIR"

# ---------------------------------------------------------------------------
# 1. Build the model-agnostic wasm glue (sherpa-onnx-wasm-web.js/.wasm)
# ---------------------------------------------------------------------------
if [ "$SKIP_BUILD" -eq 0 ]; then
  WORK_DIR="$(mktemp -d /tmp/sherpa-onnx-wasm-build.XXXXXX)"
  log "Work dir: $WORK_DIR"
  log "Cloning sherpa-onnx $SHERPA_ONNX_VERSION (shallow)..."
  git clone --depth 1 --branch "$SHERPA_ONNX_VERSION" \
    https://github.com/k2-fsa/sherpa-onnx.git "$WORK_DIR/sherpa-onnx"

  log "Pulling emscripten/emsdk:$EMSDK_VERSION image (first run may take a while)..."
  docker pull "emscripten/emsdk:$EMSDK_VERSION"

  # Mirrors sherpa-onnx $SHERPA_ONNX_VERSION ./build-wasm-simd-web.sh exactly,
  # with the make parallelism made configurable (official script hardcodes -j3).
  log "Building sherpa-onnx-wasm-web (this compiles the whole C++ core, ~10-30 min)..."
  docker run --rm \
    -v "$WORK_DIR/sherpa-onnx:/src" \
    -w /src \
    -e SHERPA_ONNX_IS_USING_BUILD_WASM_SH=ON \
    -e EMSCRIPTEN=/emsdk/upstream/emscripten \
    -e MAKE_JOBS="$MAKE_JOBS" \
    ${PROXY_ARGS[@]+"${PROXY_ARGS[@]}"} \
    "emscripten/emsdk:$EMSDK_VERSION" \
    bash -c '
      set -ex
      mkdir -p build-wasm-simd-web
      cd build-wasm-simd-web
      cmake \
        -DCMAKE_INSTALL_PREFIX=./install \
        -DCMAKE_BUILD_TYPE=Release \
        -DCMAKE_TOOLCHAIN_FILE=$EMSCRIPTEN/cmake/Modules/Platform/Emscripten.cmake \
        -DSHERPA_ONNX_ENABLE_PYTHON=OFF \
        -DSHERPA_ONNX_ENABLE_TESTS=OFF \
        -DSHERPA_ONNX_ENABLE_CHECK=OFF \
        -DBUILD_SHARED_LIBS=OFF \
        -DSHERPA_ONNX_ENABLE_PORTAUDIO=OFF \
        -DSHERPA_ONNX_ENABLE_JNI=OFF \
        -DSHERPA_ONNX_ENABLE_C_API=ON \
        -DSHERPA_ONNX_ENABLE_WEBSOCKET=OFF \
        -DSHERPA_ONNX_ENABLE_GPU=OFF \
        -DSHERPA_ONNX_ENABLE_WASM=ON \
        -DSHERPA_ONNX_ENABLE_WASM_WEB=ON \
        -DSHERPA_ONNX_ENABLE_BINARY=OFF \
        -DSHERPA_ONNX_LINK_LIBSTDCPP_STATICALLY=OFF \
        ..
      make -j"${MAKE_JOBS}"
      make install
      ls -lh install/bin/wasm/web
    '

  log "Copying glue artifacts to $OUT_DIR ..."
  cp -v "$WORK_DIR/sherpa-onnx/build-wasm-simd-web/install/bin/wasm/web/sherpa-onnx-wasm-web.js" "$OUT_DIR/"
  cp -v "$WORK_DIR/sherpa-onnx/build-wasm-simd-web/install/bin/wasm/web/sherpa-onnx-wasm-web.wasm" "$OUT_DIR/"
  # JS wrapper (OnlineRecognizer / createOnlineRecognizer), model-agnostic.
  cp -v "$WORK_DIR/sherpa-onnx/wasm/asr/sherpa-onnx-asr.js" "$OUT_DIR/"

  log "Cleaning work dir..."
  rm -rf "$WORK_DIR"
else
  log "Skipping build (--skip-build)."
fi

# ---------------------------------------------------------------------------
# 2. Fetch the small bilingual zh-en int8 model
# ---------------------------------------------------------------------------
if [ "$SKIP_MODEL" -eq 0 ]; then
  TMP_MODEL_TAR="$(mktemp /tmp/sherpa-model.XXXXXX.tar.bz2)"
  TMP_MODEL_DIR="$(mktemp -d /tmp/sherpa-model-extract.XXXXXX)"
  log "Downloading model tarball (~458MB): $MODEL_URL"
  if command -v curl >/dev/null 2>&1; then
    curl -sL --retry 3 -o "$TMP_MODEL_TAR" "$MODEL_URL"
  else
    wget -q -O "$TMP_MODEL_TAR" "$MODEL_URL"
  fi

  log "Extracting int8 model files..."
  tar xjf "$TMP_MODEL_TAR" -C "$TMP_MODEL_DIR" \
    "$MODEL_DIR_NAME/encoder-epoch-99-avg-1.int8.onnx" \
    "$MODEL_DIR_NAME/decoder-epoch-99-avg-1.int8.onnx" \
    "$MODEL_DIR_NAME/joiner-epoch-99-avg-1.int8.onnx" \
    "$MODEL_DIR_NAME/tokens.txt"

  cp -v "$TMP_MODEL_DIR/$MODEL_DIR_NAME/encoder-epoch-99-avg-1.int8.onnx" "$MODELS_DIR/encoder.int8.onnx"
  cp -v "$TMP_MODEL_DIR/$MODEL_DIR_NAME/decoder-epoch-99-avg-1.int8.onnx" "$MODELS_DIR/decoder.int8.onnx"
  cp -v "$TMP_MODEL_DIR/$MODEL_DIR_NAME/joiner-epoch-99-avg-1.int8.onnx"  "$MODELS_DIR/joiner.int8.onnx"
  cp -v "$TMP_MODEL_DIR/$MODEL_DIR_NAME/tokens.txt"                       "$MODELS_DIR/tokens.txt"

  rm -rf "$TMP_MODEL_TAR" "$TMP_MODEL_DIR"
else
  log "Skipping model download (--skip-model)."
fi

# ---------------------------------------------------------------------------
# 3. Summary
# ---------------------------------------------------------------------------
log "Done. Artifacts:"
ls -lh "$OUT_DIR" "$MODELS_DIR"
