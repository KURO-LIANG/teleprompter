# Teleprompter - Web 提词器

Vue 3 Web 提词器，支持滚动同步高亮、语音跟随自动提词、房间码多设备配对、Docker 部署。

## 主控端和从显端
![img.png](img.png)

主控端一般是电脑或者手机，方便直接粘贴或者输入提词文本。从显端一般是手机或者大屏幕显示设备，支持自动同步文本以及提词显示。

## 功能

### 可以解决什么问题？
- 大部分提词器APP都无法实现文案同步，如果用iPad提词，需要将文案从电脑上复制到iPad，苹果电脑还可以通过隔空投送一个word文档，但如果是Windows电脑，则需要借助微信或者其他方式同步文档。相当麻烦
- 目前提词器APP好用的要钱或有广告，本项目完全开源，无广告

### 核心

| 功能    | 说明                                    |
|-------|---------------------------------------|
| ⭐文案同步 | 主控端编辑提词内容，从显端自动同步显示，支持多段文案            |
| ⭐语音跟随 | 读哪里跟哪里：本地离线语音识别匹配已读内容，说了才走、停顿即停；口误/错字容错；手动拖拽后从新位置继续 |
| 提词滚动  | 输入文本，调节字号（16–200px）和滚动速度（1–20），自动平滑滚动 |
| 滚动同步高亮 | 文字滚动到哪高亮到哪，已读变色、当前字高亮                 |
| 手动调速  | 鼠标拖拽或触屏滑动实时调速，松手后自动滚动从新位置继续           |
| 3 秒倒计时 | 开始提词前 3→2→1 倒计时（60vh 大字号）             |

### 显示

| 功能 | 说明 |
|------|------|
| 镜像模式 | 水平翻转，适配提词器反射镜 |
| 绿色字体 | 高对比度绿色文字 |
| 高亮样式 | 4 选 1：绿灯模式 / 渐隐模式 / 暗化模式 / 无 |

### 同步

| 功能 | 说明                                   |
|------|--------------------------------------|
| 房间码配对 | 主控端自动生成 6 位房间码，从显端通过通过输入主控端房间号加入同一房间 |
| 数据隔离 | 不同房间码互不干扰，多人同时使用不串数据                 |
| 跨设备同步 | 自动同步文本、字号、速度、播放状态                    |
| 主从角色 | 房间内首连设备为主控，后续为从显；支持接管控制权             |

### 响应式

| 设备 | 布局 |
|------|------|
| 桌面（≥1024px） | 左侧控制面板 380px + 右侧全屏提词 |
| 平板（768–1023px） | 上下分栏，控制面板可折叠 |
| 手机（<768px） | 编辑时全屏控制面板，提词时全屏显示 + 底部控制按钮 |
| 手机横屏 | 开始提词自动请求全屏 |

## 技术栈

| 层 | 技术                               |
|---|----------------------------------|
| 前端 | Vue 3 (Composition API) + Vite 5 + sherpa-onnx WASM（本地离线语音识别） |
| 后端 | Node.js + WebSocket（ws 库）        |
| 容器化 | Docker（多阶段构建）                    |
| 部署 | Docker + Caddy 反代          |

## 项目结构

```
teleprompter/
├── index.html
├── package.json
├── vite.config.js
├── Dockerfile                          # Docker 多阶段构建
├── server.js                           # HTTP 静态服务 + WebSocket 房间管理
├── scripts/
│   └── fetch-wasm.sh                   # 下载/构建 sherpa-onnx WASM 产物到 public/wasm/
├── public/
│   ├── wasm/                           # 语音识别 wasm + 模型（scripts/fetch-wasm.sh 生成）
│   ├── asr-worker.js                   # 语音识别 Worker：加载引擎 + 流式识别
│   └── audio-worklet.js                # 音频采集：48k→16k 单声道降采样
├── src/
│   ├── main.js
│   ├── App.vue                         # 根组件：双模式切换 + 状态管理
│   ├── components/
│   │   ├── ControlPanel.vue            # 控制面板：文本/字号/速度/样式 + 房间码
│   │   └── TeleprompterDisplay.vue     # 提词显示：滚动 + 高亮 + 倒计时
│   ├── utils/
│   │   └── scriptMatcher.js            # 识别文本与稿件的前向滑窗模糊匹配
│   └── composables/
│       ├── useWebSocket.js             # WebSocket + 房间码 + 主从角色
│       ├── useVoiceFollow.js           # 语音跟随编排：状态机 + 基线管理
│       ├── useAsrEngine.js             # 识别引擎封装：加载/启停/状态
│       ├── useAudioCapture.js          # 麦克风采集：getUserMedia + AudioWorklet
│       └── useSpeechRecognition.js     # Web Speech API 语音识别（备用，当前未启用）
```

## 快速开始

```bash
npm install
npm run dev        # 开发模式（Vite 5173 + WebSocket 3001，避开常见 3000 端口冲突）
```

```bash
npm run build      # 构建
node server.js     # 生产模式（单端口：静态 + WebSocket，默认 3000，可用 PORT 环境变量覆盖）
```

## Docker 部署

```bash
# 构建镜像
docker build -t teleprompter .

# 启动容器
docker run -d -p 3000:3000 --restart always --name teleprompter teleprompter
```

> 语音识别的 wasm 与模型（`public/wasm/`，约 62MB）随镜像分发，镜像体积因此增加约 62MB；首次启用语音跟随后浏览器会缓存，二次访问免下载。

### 配置反向代理（HTTPS + 域名）

#### Nginx

```nginx
server {
    listen 443 ssl;
    server_name your-domain.com;
    ssl_certificate     /path/to/fullchain.pem;
    ssl_certificate_key /path/to/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
    }
}
```

#### Caddy 2

```caddy
your-domain.com {
    # 语音识别 wasm + 模型：immutable 长缓存，二次访问免下载
    @wasm path /wasm/*
    header @wasm Cache-Control "public, max-age=31536000, immutable"

    reverse_proxy container-name:3000
    tls your-email@example.com
}
```

> Caddy 2 自动处理 Let's Encrypt 证书和 WebSocket 升级，无需额外配置。语音识别为纯 WASM SIMD 构建，不需要 COOP/COEP 响应头，请勿添加。

### 部署流程

```bash
# 上传项目到服务器
scp -r . root@<服务器IP>:/opt/teleprompter

# 服务器上执行
ssh root@<服务器IP>
cd /opt/teleprompter
docker build -t teleprompter .
docker run -d -p 3000:3000 --restart always --name teleprompter teleprompter

# 配置 Caddy / Nginx 反代并 reload
```

## 多设备同步

### 房间码机制

主控端打开页面后自动生成 6 位房间码（如 `K7XM3R`），控制面板显示从显端完整访问地址。

| 设备 | 访问 | 角色 |
|------|------|------|
| 电脑 | `https://your-domain.com` | 自动生成房间码 → 主控 |
| iPad | `https://your-domain.com?room=K7XM3R` | 加入房间 → 从显 |
| 另一台电脑 | `https://your-domain.com` | 自动生成新房间码 → 互不干扰 |

### 数据流

```
主控端 (房间 K7XM3R)
  │ 编辑文本 / 调字号 / 调速度 / 开始提词
  ▼
server.js WebSocket (房间隔离)
  │ sync / play 消息
  ▼
从显端 (房间 K7XM3R)
  │ 自动同步文本 / 字号 / 速度 / 播放状态
```

## 操作说明

### 控制面板

| 控件 | 说明 |
|------|------|
| 文本框 | 输入或粘贴提词文本（主控端可编辑，从显端只读） |
| 字号滑块 | 16–200px，默认 64px |
| 速度滑块 | 1–20，控制滚动速度 |
| 镜像模式 | 开启后文字水平翻转 |
| 绿色字体 | 切换高对比度绿色 |
| 高亮样式 | 绿灯 / 渐隐 / 暗化 / 无 |
| 语音跟随 | 本地生效，不同步到其他设备；开启后由语音驱动滚动（详见「语音跟随」） |
| 房间码 | 主控连上后显示 6 位码 + 从显完整访问 URL |
| 开始提词 | 进入提词模式 + 3 秒倒计时 |

### 提词模式

| 操作 | 行为 |
|------|------|
| 单击文字 | 无操作 |
| 三连击 | 打开/关闭调试面板（滚动进度 + 已读字数 + 语音识别文本/匹配位置） |
| 麦克风按钮 | 语音跟随开关：灰=关 / 黄=加载中（含进度 %）/ 蓝=监听中 / 红=错误；点击开启或重试 |
| 鼠标拖拽 | 手动调整滚动位置，松手后恢复自动滚动；语音跟随开启时从新位置继续识别 |
| 触屏滑动 | 文字跟随手指，松手后恢复自动滚动 |
| 鼠标滚轮 | 调整位置，200ms 后恢复自动滚动 |
| ▶ 暂停/播放 | 切换自动滚动 |
| ■ 停止 | 退出提词，返回编辑模式 |

## 语音跟随

提词时通过本地语音识别匹配已读内容，说了才走、停顿即停，替代固定速度滚动。

### 原理与隐私

- 完全本地离线：基于 sherpa-onnx WASM + 中英双语 streaming zipformer（int8）模型，模型与 wasm 随站点自托管（`public/wasm/`）
- 无云端 API、无需 API key，语音数据不上传，只在本机浏览器内识别
- 中英文及中英混排稿件均可跟随，无需语言配置

### 设备与浏览器要求

- iPadOS / Safari 16.4+（WASM SIMD 门槛），桌面现代版 Chrome / Edge / Firefox
- 需 HTTPS（或 localhost）环境，浏览器才允许授权麦克风

### 使用步骤

1. 控制面板打开「语音跟随」开关（首次下载模型约 61MB，浏览器缓存后二次访问免下载）
2. 点击开关后按浏览器提示授权麦克风，等待模型加载（麦克风按钮黄色显示进度）
3. 开始提词即自动监听：说停就停；暂停播放时识别继续、仅滚动暂停，恢复播放后平滑追到匹配位置
4. 可随时点麦克风按钮关闭，自动回退普通时间滚动；出错（权限被拒/模型加载失败）也会回退并提示原因，可重试

### 已知局限

- 识别驱动只前进不回退：重读已读段落画面不会倒退，可手动拖拽回位，语音从新位置继续
- 繁体、口语化数字等极端情况可能出现匹配偏差，可拖拽纠正

> 兼容性现状：桌面 Chrome 已实测通过；iPad Safari（iPadOS 16.4+）为兼容目标，待真机验证。

## License

MIT
