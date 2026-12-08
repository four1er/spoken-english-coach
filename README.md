# 口语电台 · Spoken Coach

个人非商业英语口语练习网站：电台式单句播放 + 跟读录音 + AI 发音纠正。
界面结构参考了 spokendavinci.com 的播放器布局（难度筛选、对话列表、单句中英字幕、
逐词高亮），但名称、视觉素材与全部内置对话均为原创。

**使用范围：纯个人学习、非商业、不收费。**

## 功能

- **单按钮流程**：主界面只有一个「朗读并纠正」按钮。点它朗读当前句（逐词蓝色高亮，
  按实际播放位置驱动、扣掉 TTS 首尾静音、停顿锚定加权对齐；Gemini TTS 不提供强制对齐，
  这是近似同步），朗读完自动开始录音跟读，读完再点按钮结束（最长 15 秒自动结束），
  录音直接发给 AI 纠正；80 分以上通过并停在下一句等你再点，未通过显示纠正并可「再读一次」。
  对话选择（难度筛选、橙色 D 编号列表）与单句中英字幕保留。
- **朗读声音**：配置 Gemini 后用 Gemini TTS（默认 `gemini-3.8-flash-tts` + 温暖音色
  `Sulafat`，带自然美式口语 style 方向；服务端版生成并缓存到本地 `data/audio-cache/`，
  静态版由浏览器直连 Gemini 并在内存缓存、预取下一句）。模型不可用时自动依次回退
  `gemini-2.5-flash-tts`、`gemini-2.5-flash-preview-tts`，最后才用浏览器语音；
  播放器下方会显示「朗读来源」，Gemini 没用上时会写明原因，不会静默降级。
  未配置 key 时用浏览器 `speechSynthesis`，优先挑高质量 en-US 声音。
- **跟读纠音**：录音在浏览器内转 16kHz 单声道 WAV 后发给 Gemini，返回
  总分/准确度/流利度/完整度、逐词问题（漏读/读错/发音/重音/连读）、中文纠正建议和
  重试练习，问题词在句子里标红。纠音模型自动依次尝试
  `gemini-3.8-flash` → `gemini-flash-latest` → `gemini-3.5-flash-lite`
  （设置里填的自定义模型优先）；key 无效/配额/模型不可用会分别报错并列出每次尝试，
  设置里有「测试连接」可自查。
- **进度与生词**：每篇对话的当前位置、已完成句、历次得分，以及点词存下的生词
  （单词/音标/释义/原句/时间，可搜索删除），服务端版保存在本地 `data/store.json`（已 gitignore），静态版保存在浏览器 localStorage。
- **TED 数据源**：内置 TED 演讲目录（仅标题/演讲者/主题等元数据 + TED 官网链接）
  和本地导入器，见下。

## 快速开始

需要 Node.js >= 18（零依赖，无需 `npm install`）。

```bash
cp .env.example .env   # 然后把新生成的 Gemini API Key 填进 .env
node server.js         # 打开 http://localhost:4173
```

不填 key 也能打开：朗读走浏览器语音，但 AI 纠音需要 key。

## ⚠️ 关于 API Key

- 曾经在聊天里粘贴过的 key 视为已泄露：**请先去 Google AI Studio 把它作废，
  重新生成一把新的**，不要再用那把。
- **GitHub Pages 静态版**：没有后端，打开站点后在右上角「设置」里填入新 key，
  它只保存在你这台设备的浏览器 localStorage 里，调用时直连 Google Gemini，
  不进仓库、不经任何本站服务器。代价是能打开你浏览器的人能看到它，
  请勿在公共电脑上保存；建议在 Google 后台把 key 限制为仅允许
  `https://four1er.github.io` 来源（HTTP referrer）使用。设置里可随时清除。
- **本地服务端版**：key 只从服务端环境变量 `GEMINI_API_KEY` 读取，
  永远不会发到浏览器，也不会进仓库（`.env` 已 gitignore，
  仓库里只有 `.env.example` 占位符）。
- 可调参数：纠音模型默认自动链（见上）、TTS 模型默认
  `gemini-3.8-flash-tts`（账号不可用时自动回退旧模型，也可手动换）、
  声音默认 `Sulafat`（设置里还有 Aoede、Kore、Puck 等可选）。服务端版用环境变量 `GEMINI_MODEL` / `GEMINI_TTS_MODEL` /
  `GEMINI_VOICE` / `PORT`（默认 4173）；静态版在「设置」里改模型名。

## TED 内容与授权

TED 演讲内容为 **CC BY-NC-ND**：非商业、需署名、不得改编，逐字稿应与原演讲配合使用。
因此本仓库**不打包、不抓取任何 TED 逐字稿或音频**。用法是：

1. 点右上角「TED 导入」，从目录里去 TED 官网打开演讲；
2. 把你自己取得的 transcript 粘贴进导入框（可附中文译文，一行一句）；
3. 导入内容只存本地（服务端版 `data/` 已 gitignore，静态版浏览器 localStorage，永不提交），播放时页面会显示
   TED 出处与回链。仅限个人非商业学习使用。

内置的 9 篇对话（Easy/Medium/Hard 各 3 篇，日常/面试/工作/科技等主题）为原创文本，
开箱即用。

## 部署说明

### GitHub Pages（CI 自动部署，当前方式）

站点地址：<https://four1er.github.io/spoken-english-coach/>

每次 push 到 `main`（或在 Actions 页手动 Run workflow），
`.github/workflows/pages.yml` 会：语法检查 → `node scripts/build-static.js`
生成静态版 `dist/`（对话数据由 `content.js` 在构建时内嵌）→ 冒烟检查
（含密钥模式扫描，命中即拒绝部署）→ 部署到 GitHub Pages。

注意：**仓库与 Pages 站点都是公开的**（任何人有链接都能打开；仓库不含 key 与个人数据）。
站点不含任何 key 和个人数据：进度、生词、TED 导入、你填的 Gemini key
都只存在你自己浏览器的 localStorage 里，换设备/清浏览器数据会丢。
麦克风录音在 https 的 Pages 上可用。

本地预览静态版：`npm run build:static` 后用任意静态服务器打开 `dist/`。

### 本地服务端版（可选）

- 本地跑：`node server.js`，浏览器开 `http://localhost:4173`（录音可用），
  进度/生词/TED 导入存本地 `data/store.json`，key 藏在服务端环境变量里。
- 云主机/容器：把仓库部署到任意能跑 Node 的地方（自己的 VPS、Cloud Run、Railway 等），
  在平台 secrets 里设置 `GEMINI_API_KEY`。注意麦克风录音要求 https（或 localhost），
  且 `data/` 在无状态平台上重启会丢。

## 结构

```
server.js        零依赖 Node 服务端：静态文件、进度/生词/TED 导入存储、Gemini TTS 与纠音代理
content.js       原创对话库 + TED 目录元数据（无逐字稿）
public/          前端（index.html / styles.css / app.js / timing.js 高亮同步），服务端版与静态版共用
scripts/build-static.js  生成 GitHub Pages 静态版 dist/（数据由 content.js 内嵌）
.github/workflows/pages.yml  CI：检查 → 构建静态版 → 部署 GitHub Pages
data/            本地数据与音频缓存（gitignore，不提交）
dist/            静态构建产物（gitignore，CI 现场生成）
.env.example     环境变量模板（占位符）
```
