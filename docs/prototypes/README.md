# 原型目录（Prototypes）

本目录集中存放 Crux 的前端交互原型与视觉探索 HTML，避免散落在仓库根目录或普通文档目录下。

## 目录规范

- 独立页面原型优先保持单文件自包含，或以 `<名称>/` 子目录成套存放 HTML/CSS/JS。
- 仅在已评审定稿且需要团队共享时再纳入 Git 跟踪；临时探索稿可本地保留，不必污染根目录。
- 如需引用仓库设计令牌（如 `my-tokens.css`），统一使用相对路径 `../../src/renderer/src/my/...`。

## 现有原型

| 文件 | 用途 |
| --- | --- |
| `artifacts-space-prototype.html` | 产物空间交互原型 |
| `requirement-interaction-prototype.html` | 需求工作台交互原型（含同名 `.css` / `.js`） |
| `workspace-governance-prototype.html` | 工作区治理交互原型 |
| `workspace-governance-v4-prototype.html` | 工作区治理 v4 原型 |
| `crux_t3.html` | 对话界面样式参考原型 |
| `t3-uiux-patterns.html` | 对话交互模式参考原型 |
