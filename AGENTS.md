# DSH 禅道工作台协作规范

- 使用中文沟通。插件包根目录包含 Host、Client 和面板静态资源，由 `pnpm install --frozen-lockfile` 安装依赖。
- 业务逻辑、状态和交互改动按 TDD。启动类测试使用独立临时 `dataDir`，整包回归隔离 `DSH_HOME`、`TEMP` 和 `TMP`，结束后清理临时产物。
- 开发以 Windows 桌面版 DSH 为准，生产验收包含 Linux + Nginx 网页版。验证相对路由、安装、启动和核心操作。实际宿主或代理环境未验收时标明待验证项。无需使用浏览器或 Playwright 截图。
- 用户配置、凭据、导入资料、批次草稿和历史回执保存在对应的数据目录或资料归档中。避免在开发验证中触碰实际禅道数据与现用 DSH profile。
- 功能变更在 `log/` 按所属模块追加，记录时间（精确至分钟）、`git config user.name`、变更类型及原因。
