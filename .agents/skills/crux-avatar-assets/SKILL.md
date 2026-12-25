---
name: crux-avatar-assets
description: 为 Crux 项目生成、扩充或重做成套的透明用户头像与 Agent 头像，导出可直接引用的 WebP 素材，按请求接入现有头像选择器。适用于少男少女头像、非人形 Agent 缩略图和头像素材验收。
---

# Crux 头像素材

从项目根目录工作。先查看 `src/renderer/src/assets/avatars/README.md` 和对应素材目录，确认已有形象、文件名和要补充的视觉差异。用户给出的数量、年龄、参考图和交付范围优先。

## 生成

- **用户头像**用柔光 3D 卡通胸像。项目默认是 16–19 岁的少年少女，以东亚形象为主，搭配部分其他族裔形象。通过脸型、发型、肤色、衣着和配饰塑造不同人。参考图用来对齐比例、材质和光线，各人物保留独立形象。头发完整入画，脸居中，肩部自然收在下缘。
- **Agent 头像**用非人形的软绒几何造型。短绒材质、圆润倒角和正面双黑色胶囊眼沿用现有系列。每款靠轮廓和主色区分。选项使用缩略图，辅助名称描述颜色或形状，避免给图片绑定职业或用途。
- 使用内置 ImageGen，每个独立头像单独生成，启用透明背景。用现有同类素材或用户提供的图片作风格参考。主体周围保留净空，避免底盘、黑底、伪棋盘格、描边、投影和文字。生成后先检查整批的年龄感、轮廓和风格，再对有偏差的图做定向重试。

## 导出与验收

图片为 `256 × 256` 透明 RGBA WebP。用可读的小写短横线名称，例如 `mint-bob.webp`、`orbit-ring.webp`。新增头像使用新文件名。明确指定替换时沿用被替换头像的已保存 ID。

从项目根目录运行以下命令。脚本依赖 Python 和 Pillow，输出目录提前建好，临时导出和检查放在系统 TEMP。

```text
python .agents/skills/crux-avatar-assets/scripts/avatar_assets.py export --kind user SOURCE.png OUTPUT.webp
python .agents/skills/crux-avatar-assets/scripts/avatar_assets.py verify OUTPUT.webp
python .agents/skills/crux-avatar-assets/scripts/avatar_assets.py preview --circle PREVIEW.png FIRST.webp SECOND.webp
```

脚本保留源图的 Alpha 通道，处理居中与留白，并校验尺寸和透明角。查看浅色、深色和 24 px 预览，确认边缘干净、缩小后仍能分辨。用户头像用 `--circle` 检查圆形裁剪下的脸部，Agent 头像用方形预览。交付独立图片、可打开的预览和实际生成提示词。

只交付图片时按请求存放素材。需要在 Crux 内选择、保存或更换头像时，读 [应用接入](references/app-integration.md)。
