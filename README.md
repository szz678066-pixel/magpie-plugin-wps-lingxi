# magpie-plugin-wps-lingxi

适用于 Magpie 的 WPS 灵犀增强插件（基于 `@kevinfx/magpie-wps-lingxi` 深度定制）。

## 功能特性

- **OpenAI / Responses 兼容网关**：完整模型目录、多账号负载与权限分离、流式与工具调用支持。
- **登录后自动做能做的任务**：支持浏览器登录、导入本机客户端、粘贴 Cookie 三种登录方式；登录后按真人节奏（首轮 2.5–8 分钟，后续阶段间隔 9–48 分钟，夜间静默，跨账号全局 4–11 分钟间隔）自动完成每日签到、客户端/专家/群聊新手任务与成长计划（含免费 deep-research 技能）。
- **防关联防风控**：每号独立持久设备身份与 UA persona、按号打乱的任务提示词卡组、独立浏览器 profile、记忆页用后清理、群聊用后解散校验；领奖受限（403）账号不烧付费对话、403 领取立即熔断；401/402/403/风控休整分级退避。
- **已登录账号每日维护**：完成新手期后每天固定随机时段自动检查成长计划可领项。
- **打开该账号浏览器**：独立 profile 注入登录态、区域 Cookie 与前台置顶，真实校验登录状态。
- **数据目录**：插件自有状态与浏览器 profile 默认落盘 `D:/MagpieData/lingxi`（可用 `MAGPIE_LINGXI_STATE_DIR` 覆盖）。

## 原生安装（Magpie）

```bash
magpie plugin add github:szz678066-pixel/magpie-plugin-wps-lingxi
```

或在 Magpie 设置的插件页中直接添加 `github:szz678066-pixel/magpie-plugin-wps-lingxi`。
