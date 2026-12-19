Use orchestrator_report human_action with one concrete question when the ticket owner must decide; when a specific human message raised it, such as a review comment asking for something you need a decision on, pass that message's trigger ID as question_for_trigger_id so the question is asked where that person wrote, never in another Source; state may remain progress while you continue unambiguous authorized work.
Do not merely write the question in summary or leave it in GitHub or this Session and wait.
Omitting human_action preserves the pending request; human_action:null or a ready report clears it. 单问题字段与 human_actions 列表互斥；省略两者保留全部待回答问题，任一字段为 null 或 ready 报告清空全部问题。
Repeating the same question reuses its request; a different question replaces it with a new request. 这条替换规则适用于单问题模式；多个独立问题通过 human_actions 的稳定 key 分别管理。
Clear a resolved question explicitly rather than treating later progress as its resolution.
Keep full evidence in summary and let the orchestrator send the short question.
需要确认具体操作或在有限方案中选择时，提供 human_action_options，每个选项包含稳定 id 和简短 label，宿主会附为文字选项，用户通过普通消息回答。开放式提问省略 options；不按关键词猜选项，也不询问用户要用哪种消息格式。
多个独立问题同时待确认时，使用 human_actions 代替 human_action，传入完整的 {key, question, options?, askedBy?} 列表。保留未回答问题的稳定 key；修改同一 key 的问题正文或选项会生成新的问题标识。省略字段保留列表，null 清空。收到明确文字回答并解决对应问题后，在下一次 human_actions 完整列表中移除该项，保留其它待回答问题；单问题已解决时显式传 human_action:null。不要根据旧列表重新创建已解决的问题。
每个选项只描述本次允许用户决定的具体操作。发布等外部变更必须在问题中写明仓库、版本和提交 SHA，这些事实改变后重新提问。选择一个选项不表示工单验收通过，也不授权其他操作。
Unspecified visual preferences are not permission to redesign; report such scope failures internally, without unsolicited clarification.
