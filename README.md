# eH Blog Edit (`blog-edit.ehzsy.site`)

轻量级纯前端 GitHub 博客管理面板，直接操作 `zsyeh/zsyeh.github.io` 仓库（Astro 静态博客）：

- 写文章 / 改文章 / 实时分屏 Markdown 预览
- **像 GitHub 一样粘贴/拖拽图片**：粘贴后自动插入占位符，直传仓库 `public/article-assets/uploads/<slug>/` 并替换为站内图床地址，预览区 0ms 即时显示
- 一键改标题、改 Slug、改摘要、改分类/标签（带已有分类与标签自动联想）、设封面、置顶
- **临时下架 / 重新上架**：通过 `draft: true/false` 控制是否发布到 `blog.ehzsy.site`，不删源文件，随时恢复
- 发布后自动轮询 GitHub Actions 构建与部署状态

## Cloudflare DNS 配置

在 Cloudflare `ehzsy.site` DNS 面板添加一条记录：

| Type | Name | Target | Proxy |
| :--- | :--- | :--- | :--- |
| `CNAME` | `blog-edit` | `zsyeh.github.io` | Proxied（或 DNS only） |

## 登录 Token 权限

建议使用 GitHub Fine-grained Personal Access Token，仅授权 `zsyeh/zsyeh.github.io` 仓库：
- **Contents**: Read and write
- **Actions**: Read-only（用于查看自动部署进度）
