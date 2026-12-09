# Router 联系人画像

联系人与共享记忆分开。运行时资料位于 data/contacts/（旧版目录布局在状态目录下）；真实档案不进 Git。

- contacts/index.md：Markdown 索引，一人一行，例如 [林示例](people/lin-example.md) — 计算平台；常用称呼林工。
- contacts/people/<唯一短名>.md：一人一档。正文记录身份与关系、工作范围、长期关注和稳定偏好。核实过的账号与来源线索可附在末尾，供区分重名和回查。
- Router 用已有 read、write、edit 读写。知道确切文件就直接读，否则查 Markdown 索引。不自动带入全体联系人，不凭同名合并，缺档不阻塞当前事项。一次性交办留在任务里。
