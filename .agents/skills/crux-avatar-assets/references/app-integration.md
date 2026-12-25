# 应用接入

## 素材与目录

- 用户素材放进 `src/renderer/src/assets/avatars/user/`，Agent 素材放进 `src/renderer/src/assets/avatars/agent/`。
- 在 `src/renderer/src/assets/avatars/README.md` 对应表格登记，引用路径用 `@/assets/avatars/<user|agent>/<id>.webp`。
- 新素材用文件名去掉扩展名作为稳定 ID。现有选择通过 ID 读取，扩充时保留已发布的 ID。替换素材时检查同一 ID 的所有引用，迁移已有 ID 需要明确需求。

## 用户选择器

在 `src/renderer/src/my/user-profile.ts` 导入图片并新增 `USER_AVATARS` 条目。个人资料中的选择器由这份目录生成，左下角账号菜单也使用它。现有逻辑按账号在当前设备保存 ID。默认名字首字与匿名图片是两个可区分的状态。

## Agent 选择器

在 `src/shared/crux-schema.ts` 的 `cruxAgentAvatarIdSchema` 加入新 ID，在 `src/renderer/src/crux/AgentAvatar.tsx` 导入图片并新增 `AVATARS` 条目。新建表单和已有 Agent 的详情设置共用选择器。若调整网格列数，同步调整方向键的上下移动距离并走查最后一行。共享快照与写入命令使用同一 ID 校验，团队部署需配套更新桌面端和团队服务。

## 验收

- 对新增素材运行脚本的 `verify`。核对素材目录、选择器登记和清单的名称一一对应。
- 用户头像在个人资料中选择，核对账号缩略图即时更新、撤销和刷新后仍保留。Agent 分别验证新建和详情修改，检查保存后头像正确、撤销、历史 ID 兼容。
- 检查深浅主题、三档密度和窄窗口。扩充网格时检查键盘焦点、滚动、末行可达性和减少动态效果。
- 跑 `npm run check:ui`、`npm run typecheck`、`npm run build`。改动 Agent 共享校验时，额外运行 `npm run typecheck --prefix packages/team-service` 和 `npm run build --prefix packages/team-service`。验证产物和临时脚本放在系统 TEMP。
