# Paper Reader

桌面端 PDF 阅读与整篇翻译工具。基于 Electron + React + TypeScript + PDF.js，翻译由 PDFMathTranslate-next 2.10.2 / BabelDOC 0.7.1 引擎完成，保留原论文排版生成中文对照版。

## 功能

- **双栏对照阅读**：原文 / 译文 / 对照三种模式，左右可拖动分栏，支持同步翻页、同步缩放。
- **阅读工具**：目录、页码跳转、上一页/下一页、缩放与适宽、悬浮搜索条（Ctrl+F）、划词翻译气泡。
- **整篇翻译**：选择范围（仅正文 / 全文 / 自定义页码）→ 后台翻译 → 进度与取消 → 完成后自动加载译文；缓存命中不重复翻译。

## 系统要求

- Windows
- 翻译需要联网，并在设置中填入自己的 API Key（OpenAI 兼容接口，默认 DeepSeek）

## 下载安装

**右侧 Releases 页面有安装包，下载 `Paper.Reader-0.1.0-setup.exe` 即可使用。**

- 安装目录可自定义；安装程序会自动把约 336 MB 的翻译模型与字体初始化到当前用户目录，安装时间因此多约 30–60 秒。
- 安装包未签名，SmartScreen 提示时选择“更多信息 → 仍要运行”。
- 便携版（zip）解压即用，首次启动会自动完成同样的模型初始化。
- 静默安装：`Paper.Reader-0.1.0-setup.exe /S`

## 从源码运行

```bash
pnpm install
pnpm build
pnpm start
```

## 技术栈

Electron 45 · React 19 · TypeScript 5 · PDF.js 6 · HeroUI v3 · esbuild · Python 3.13（PDFMathTranslate-next / BabelDOC）
