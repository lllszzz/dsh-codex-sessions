// Browser half of dsh-codex-sessions: the **Codex sessions** sidebar entry and
// the management page behind it. The page lists local Codex sessions, renders
// one focused transcript (live agent text, live command output, collapsed
// reasoning), sends messages to one session or one broadcast to many, starts a
// new Codex session in a chosen cwd, interrupts a running turn, and resolves
// pending Codex approvals (a user-only decision).
//
// Hand-written in the module format the DSH client module loader publishes,
// so there is no build step and no JSX. Only `react` is required; every other
// primitive (icons, buttons, pills, notices, composer) is local and themed
// exclusively through the --dsw-alias-* tokens named in CONTRACT.md.
window.__ModuleLoader__.load({
  id: 'dsh-codex-sessions',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const Fragment = React.Fragment;

    /** Dictionary namespace shared with ctx.locale (panel + main registrations). */
    const NS = 'dsh-codex-sessions';
    /** Shared by the sidebar entry id and the main keyed slot. */
    const PANEL_ID = 'codex-sessions';
    /** Host API prefix from CONTRACT.md. */
    const API_BASE = '/codex-sessions/api';
    /** Poll cadence: session list slower, focused transcript faster. */
    const POLL_STATE_MS = 2500;
    const POLL_THREAD_MS = 1200;
    /**
     * The Host clamps `limit` to config.maxSessions (default 100), so asking
     * for a large page returns every session the Host will list instead of a
     * hard-coded 50-row slice.
     */
    const STATE_LIMIT = 1000;
    const DEFAULT_TURNS = 20;
    const MAX_TEXT = 12000;
    const MAX_SUMMARY = 4000;
    const MAX_JSON = 4000;
    const MAX_ITEMS_PER_TURN = 200;
    const MAX_TURNS = 100;
    const MAX_WARNINGS = 4;
    const RECENT_CWDS_KEY = 'dsh-codex-sessions:recent-cwds';
    const MAX_RECENT_CWDS = 8;
    const CWD_LIST_ID = 'dcs-cwd-options';

    /* ----------------------------------------------------------------------
     * Dictionaries. Chinese is primary; English is complete too so the
     * locale fallback chain (and the reader) always lands on real text.
     * Flat keys with {name} placeholders, matching ctx.locale.register.
     * -------------------------------------------------------------------- */
    const DICTS = {
      zh: {
        panel: 'Codex 会话',

        'header.search': '搜索会话',
        'header.searchPlaceholder': '按标题、目录、模型搜索…',
        'header.clearSearch': '清除搜索',
        'header.refresh': '刷新',
        'header.newSession': '新建会话',

        'ready.connecting': '正在连接…',
        'ready.ok': 'Codex 已就绪',
        'ready.notReady': 'Codex 后端未就绪',
        'ready.failed': '连接失败',
        'ready.running': '运行中 {n}',
        'ready.pathTitle': 'Codex 路径：{path}',

        'error.network': '无法连接 DSH 后端，请检查服务是否运行。',
        'error.unauthorized': 'DSH 会话鉴权失败，请刷新页面或重新登录。',
        'error.notReady': 'Codex 后端未就绪，请确认本机已安装 codex 并能启动 app-server。',
        'error.notFound': '会话不存在或已被移除。',
        'error.badRequest': '请求参数无效。',
        'error.busy': '当前有操作正在进行，请稍后重试。',
        'error.codex': 'Codex 调用失败。',
        'error.internal': 'DSH 后端内部错误。',
        'error.badResponse': '后端返回了无法识别的响应。',
        'error.http': '请求失败（HTTP {status}）。',
        'error.generic': '操作失败。',
        'error.retry': '重试',
        'error.dismiss': '关闭提示',

        'notice.staleList': '会话列表刷新失败，显示上次结果。',
        'notice.staleThread': '会话记录刷新失败，显示上次内容。',
        'notice.warningsMore': '另有 {n} 条提示',
        'notice.truncated': '仅显示最近的内容，更早的记录已省略。',
        'notice.fullLoad': '加载完整记录',
        'notice.fullCapped': '已达到加载上限（最近 100 轮、最多 5000 项）；更早内容请在 Codex 客户端查看。',
        'notice.clipped': '内容过长，已截断显示。',
        'notice.clippedTail': '内容过长，只显示最新部分。',

        'list.aria': 'Codex 会话列表',
        'list.count': '{n} 个会话',
        'list.countFiltered': '匹配 {n} / {total} 个',
        'list.selectAll': '全选当前列表',
        'list.clearSelection': '清除选择',
        'list.selectedCount': '已选 {n} 个会话',
        'list.selectedOneHint': '再选 1 个即可并行派发',
        'list.dispatch': '并行派发',
        'list.loading': '正在读取 Codex 会话…',
        'list.emptyTitle': '还没有 Codex 会话',
        'list.emptyHint': '新建一个会话，或先在本机运行 codex 再刷新。',
        'list.emptyAction': '新建会话',
        'list.noMatchTitle': '没有匹配的会话',
        'list.noMatchHint': '试试其他关键词，或清除搜索条件。',
        'list.clearSearchAction': '清除搜索',
        'list.errorTitle': '无法读取会话列表',
        'list.errorHint': '请确认 DSH Host 与 Codex 后端可用后重试。',
        'list.unknownTitle': '未命名会话',
        'list.selectSession': '选择会话：{title}',
        'list.openSession': '查看会话：{title}',
        'list.noCwd': '未提供目录',
        'list.pendingApprovals': '待审批 {n}',

        'time.justNow': '刚刚',
        'time.minutes': '{n} 分钟前',
        'time.hours': '{n} 小时前',
        'time.days': '{n} 天前',
        'time.updatedTitle': '最后更新：{time}',
        'time.createdTitle': '创建于：{time}',

        'status.running': '运行中',
        'status.waitingApproval': '等待审批',
        'status.waitingInput': '等待输入',
        'status.idle': '空闲',
        'status.notLoaded': '未加载',
        'status.error': '出错',
        'status.unknown': '未知',

        'tool.inProgress': '进行中',
        'tool.pending': '等待中',
        'tool.completed': '已完成',
        'tool.failed': '失败',
        'tool.declined': '已拒绝',
        'tool.cancelled': '已取消',

        'turn.inProgress': '进行中',
        'turn.interrupted': '已中断',
        'turn.failed': '失败',
        'turn.errorTitle': '回合出错',
        'turn.waiting': '等待输出…',

        'thread.emptyTitle': '选择一个会话',
        'thread.emptyHint': '从左侧选择 Codex 会话查看记录，或新建一个会话。',
        'thread.loading': '正在加载会话记录…',
        'thread.bootLoading': '正在连接 Codex 会话…',
        'thread.errorTitle': '无法加载会话记录',
        'thread.notFoundHint': '会话可能已归档或被移除，可以重试或选择其他会话。',
        'thread.pickOther': '选择其他会话',
        'thread.backToList': '返回列表',
        'thread.copyId': '复制会话 ID',
        'thread.copied': '已复制',
        'thread.interrupt': '中断',
        'thread.interrupting': '正在中断…',
        'thread.returnDispatch': '返回并行派发',
        'thread.selectedHint': '已选 {n} 个会话；当前正在查看其中一个。',
        'thread.transcriptAria': '会话记录',
        'thread.noTurns': '这个会话还没有消息。',
        'thread.jumpLatest': '跳到最新',

        'item.you': '你',
        'item.answer': 'Codex 回答',
        'item.agentProgress': 'Codex 过程',
        'item.live': '实时',
        'item.typing': '正在生成…',
        'item.reasoning': '思考过程',
        'item.reasoningSummary': '摘要',
        'item.reasoningContent': '详情',
        'item.reasoningEmpty': '（没有可显示的思考内容）',
        'item.command': '命令',
        'item.commandCwd': '目录：{cwd}',
        'item.exitCode': '退出码 {code}',
        'item.liveOutput': '实时输出',
        'item.waitingOutput': '等待输出…',
        'item.noOutput': '（无输出）',
        'item.fileChanges': '文件变更',
        'item.noChanges': '（没有变更详情）',
        'item.mcpTool': 'MCP 工具',
        'item.toolCall': '工具调用',
        'item.arguments': '参数',
        'item.result': '结果',
        'process.title': '执行过程',
        'process.expand': '展开执行过程',
        'process.collapse': '收起执行过程',
        'process.running': '运行中',
        'process.waiting': '等待 Codex 开始执行…',
        'process.count.reasoning': '思考',
        'process.count.commands': '命令',
        'process.count.files': '文件',
        'process.count.tools': '工具',
        'process.count.progress': '进度',
        'process.count.other': '其他',
        'item.details': '参数与结果',
        'item.detailsAgents': '代理状态',
        'item.webSearch': '网页搜索',
        'item.plan': '计划',
        'item.collab': '协作代理',
        'item.receivers': '接收会话',
        'item.other': '其他事件',
        'item.compaction': '上下文已压缩',
        'item.phaseFinal': '最终答复',
        'item.phaseCommentary': '过程说明',

        'change.add': '新增',
        'change.delete': '删除',
        'change.update': '修改',
        'change.rename': '重命名',
        'change.other': '变更',

        'approvals.aria': '待审批的 Codex 请求',
        'approvals.title': '待你审批的 Codex 请求',
        'approvals.count': '{n} 条待处理',
        'approvals.userOnly': '仅限你本人决定 · DSH 代理不会自动批准',
        'approvals.kind.command': '命令执行',
        'approvals.kind.fileChange': '文件变更',
        'approvals.kind.permissions': '权限请求',
        'approvals.kind.userInput': '等待输入',
        'approvals.kind.other': '请求',
        'approvals.threadFallback': '会话 {id}',
        'approvals.openThread': '查看会话',
        'approvals.method': '方法：{method}',
        'approvals.requestId': '请求 ID：{id}',
        'approvals.details': '请求详情',
        'approvals.allowOnce': '允许一次',
        'approvals.allowSession': '本会话允许',
        'approvals.deny': '拒绝',
        'approvals.submitting': '正在提交…',
        'approvals.missingId': '缺少请求 ID，无法从界面处理。',
        'approvals.failed': '审批提交失败',

        'composer.aria': '消息内容',
        'composer.placeholder': '给 {name} 发送消息…',
        'composer.placeholderGeneric': '给 Codex 会话发送消息…',
        'composer.send': '发送',
        'composer.sending': '发送中…',
        'composer.hint': 'Enter 发送 · Shift+Enter 换行 · 自动判断新回合或引导当前回合',
        'composer.hintRunning': '回合运行中：发送会尝试引导当前回合，否则开启新回合 · Enter 发送 · Shift+Enter 换行',
        'composer.empty': '消息不能为空。',
        'composer.failed': '发送失败',
        'composer.sentNew': '已发送，已开启新回合。',
        'composer.sentSteer': '已发送，已引导当前回合。',
        'composer.sent': '已发送。',
        'composer.interruptedOk': '已请求中断当前回合。',
        'composer.interruptedNone': '没有可中断的运行中回合。',
        'composer.interruptFailed': '中断失败',

        'new.title': '新建 Codex 会话',
        'new.subtitle': '选择工作目录并写下第一条消息，DSH 会启动一个新的 Codex 会话。',
        'new.cwd': '工作目录 (cwd)',
        'new.cwdPlaceholder': '/path/to/project',
        'new.cwdHint': '默认：{cwd}',
        'new.cwdRequired': '请填写工作目录。',
        'new.message': '第一条消息',
        'new.messagePlaceholder': '描述你希望 Codex 完成的任务…',
        'new.messageRequired': '请填写第一条消息。',
        'new.start': '开始会话',
        'new.starting': '正在创建…',
        'new.cancel': '取消',
        'new.close': '关闭新建会话面板',
        'new.failed': '创建会话失败',
        'new.created': '已创建并开始新的 Codex 会话。',
        'new.hint': 'Enter 开始会话 · Shift+Enter 换行',

        'dispatch.title': '并行派发',
        'dispatch.subtitle': '一条消息同时发送到已选的 {n} 个会话；各会话独立运行。',
        'dispatch.selected': '已选会话',
        'dispatch.open': '查看',
        'dispatch.remove': '取消选择：{title}',
        'dispatch.placeholder': '输入要发送到 {n} 个会话的指令…',
        'dispatch.send': '发送到 {n} 个会话',
        'dispatch.sending': '正在发送到 {n} 个会话…',
        'dispatch.hint': 'Enter 发送 · Shift+Enter 换行 · 每个会话自动判断新回合或引导当前回合',
        'dispatch.empty': '消息不能为空。',
        'dispatch.none': '选择至少 2 个会话后可并行派发。',
        'dispatch.noSessions': '没有可派发的已选会话。',
        'dispatch.failed': '并行派发请求失败',
        'dispatch.sentAll': '已发送到全部 {n} 个会话。',
        'dispatch.summary': '{ok} 个成功，{failed} 个失败。',
        'dispatch.retryFailed': '仅重试失败项（{n}）',
        'dispatch.resultNew': '已发送 · 新回合',
        'dispatch.resultSteer': '已发送 · 已引导',
        'dispatch.resultOk': '已发送',
        'dispatch.missingResult': '未返回结果',
        'dispatch.perSessionError': '发送失败：{message}',
      },
      en: {
        panel: 'Codex sessions',

        'header.search': 'Search sessions',
        'header.searchPlaceholder': 'Search title, cwd, model…',
        'header.clearSearch': 'Clear search',
        'header.refresh': 'Refresh',
        'header.newSession': 'New session',

        'ready.connecting': 'Connecting…',
        'ready.ok': 'Codex ready',
        'ready.notReady': 'Codex backend not ready',
        'ready.failed': 'Connection failed',
        'ready.running': '{n} running',
        'ready.pathTitle': 'Codex path: {path}',

        'error.network': 'Cannot reach the DSH backend. Check that the server is running.',
        'error.unauthorized': 'DSH session authentication failed. Refresh the page or sign in again.',
        'error.notReady': 'Codex backend is not ready. Confirm codex is installed and can start app-server.',
        'error.notFound': 'The session does not exist or was removed.',
        'error.badRequest': 'The request was invalid.',
        'error.busy': 'Another operation is in progress. Try again shortly.',
        'error.codex': 'The Codex call failed.',
        'error.internal': 'DSH backend internal error.',
        'error.badResponse': 'The backend returned an unrecognized response.',
        'error.http': 'Request failed (HTTP {status}).',
        'error.generic': 'The operation failed.',
        'error.retry': 'Retry',
        'error.dismiss': 'Dismiss notice',

        'notice.staleList': 'Session list refresh failed; showing the last result.',
        'notice.staleThread': 'Transcript refresh failed; showing the last content.',
        'notice.warningsMore': '{n} more notices',
        'notice.truncated': 'Only the latest content is shown; earlier records were omitted.',
        'notice.fullLoad': 'Load full transcript',
        'notice.fullCapped': 'Load limit reached (latest 100 turns, up to 5000 items); see the Codex client for older content.',
        'notice.clipped': 'Content was too long and was truncated.',
        'notice.clippedTail': 'Content is long; only the newest part is shown.',

        'list.aria': 'Codex sessions list',
        'list.count': '{n} sessions',
        'list.countFiltered': '{n} of {total} match',
        'list.selectAll': 'Select all listed sessions',
        'list.clearSelection': 'Clear selection',
        'list.selectedCount': '{n} sessions selected',
        'list.selectedOneHint': 'Select 1 more to dispatch in parallel',
        'list.dispatch': 'Dispatch in parallel',
        'list.loading': 'Loading Codex sessions…',
        'list.emptyTitle': 'No Codex sessions yet',
        'list.emptyHint': 'Start a new session, or run codex on this machine and refresh.',
        'list.emptyAction': 'New session',
        'list.noMatchTitle': 'No matching sessions',
        'list.noMatchHint': 'Try another keyword or clear the search.',
        'list.clearSearchAction': 'Clear search',
        'list.errorTitle': 'Cannot load sessions',
        'list.errorHint': 'Confirm the DSH Host and Codex backend are available, then retry.',
        'list.unknownTitle': 'Untitled session',
        'list.selectSession': 'Select session: {title}',
        'list.openSession': 'Open session: {title}',
        'list.noCwd': 'No cwd',
        'list.pendingApprovals': '{n} approvals',

        'time.justNow': 'just now',
        'time.minutes': '{n}m ago',
        'time.hours': '{n}h ago',
        'time.days': '{n}d ago',
        'time.updatedTitle': 'Last updated: {time}',
        'time.createdTitle': 'Created: {time}',

        'status.running': 'Running',
        'status.waitingApproval': 'Awaiting approval',
        'status.waitingInput': 'Awaiting input',
        'status.idle': 'Idle',
        'status.notLoaded': 'Not loaded',
        'status.error': 'Error',
        'status.unknown': 'Unknown',

        'tool.inProgress': 'In progress',
        'tool.pending': 'Pending',
        'tool.completed': 'Completed',
        'tool.failed': 'Failed',
        'tool.declined': 'Declined',
        'tool.cancelled': 'Cancelled',

        'turn.inProgress': 'In progress',
        'turn.interrupted': 'Interrupted',
        'turn.failed': 'Failed',
        'turn.errorTitle': 'Turn error',
        'turn.waiting': 'Waiting for output…',

        'thread.emptyTitle': 'Select a session',
        'thread.emptyHint': 'Choose a Codex session on the left to inspect its transcript, or start a new one.',
        'thread.loading': 'Loading transcript…',
        'thread.bootLoading': 'Connecting to Codex sessions…',
        'thread.errorTitle': 'Cannot load transcript',
        'thread.notFoundHint': 'The session may have been archived or removed; retry or pick another session.',
        'thread.pickOther': 'Pick another session',
        'thread.backToList': 'Sessions',
        'thread.copyId': 'Copy session ID',
        'thread.copied': 'Copied',
        'thread.interrupt': 'Interrupt',
        'thread.interrupting': 'Interrupting…',
        'thread.returnDispatch': 'Back to parallel dispatch',
        'thread.selectedHint': '{n} sessions selected; viewing one of them.',
        'thread.transcriptAria': 'Session transcript',
        'thread.noTurns': 'This session has no messages yet.',
        'thread.jumpLatest': 'Jump to latest',

        'item.you': 'You',
        'item.answer': 'Codex answer',
        'item.agentProgress': 'Codex progress',
        'item.live': 'Live',
        'item.typing': 'Generating…',
        'item.reasoning': 'Reasoning',
        'item.reasoningSummary': 'Summary',
        'item.reasoningContent': 'Details',
        'item.reasoningEmpty': '(no reasoning content)',
        'item.command': 'Command',
        'item.commandCwd': 'cwd: {cwd}',
        'item.exitCode': 'exit {code}',
        'item.liveOutput': 'Live output',
        'item.waitingOutput': 'Waiting for output…',
        'item.noOutput': '(no output)',
        'item.fileChanges': 'File changes',
        'item.noChanges': '(no change details)',
        'item.mcpTool': 'MCP tool',
        'item.toolCall': 'Tool call',
        'item.arguments': 'Arguments',
        'item.result': 'Result',
        'process.title': 'Process',
        'process.expand': 'Expand process',
        'process.collapse': 'Collapse process',
        'process.running': 'Running',
        'process.waiting': 'Waiting for Codex to start…',
        'process.count.reasoning': 'Reasoning',
        'process.count.commands': 'Commands',
        'process.count.files': 'Files',
        'process.count.tools': 'Tools',
        'process.count.progress': 'Progress',
        'process.count.other': 'Other',
        'item.details': 'Arguments & result',
        'item.detailsAgents': 'Agent states',
        'item.webSearch': 'Web search',
        'item.plan': 'Plan',
        'item.collab': 'Collaborating agent',
        'item.receivers': 'Receiving sessions',
        'item.other': 'Other event',
        'item.compaction': 'Context compacted',
        'item.phaseFinal': 'Final answer',
        'item.phaseCommentary': 'Commentary',

        'change.add': 'Added',
        'change.delete': 'Deleted',
        'change.update': 'Modified',
        'change.rename': 'Renamed',
        'change.other': 'Changed',

        'approvals.aria': 'Codex requests awaiting approval',
        'approvals.title': 'Codex requests awaiting your approval',
        'approvals.count': '{n} pending',
        'approvals.userOnly': 'Your decision only · DSH agents never auto-approve',
        'approvals.kind.command': 'Command',
        'approvals.kind.fileChange': 'File change',
        'approvals.kind.permissions': 'Permissions',
        'approvals.kind.userInput': 'User input',
        'approvals.kind.other': 'Request',
        'approvals.threadFallback': 'Session {id}',
        'approvals.openThread': 'Open session',
        'approvals.method': 'Method: {method}',
        'approvals.requestId': 'Request ID: {id}',
        'approvals.details': 'Request details',
        'approvals.allowOnce': 'Allow once',
        'approvals.allowSession': 'Allow for session',
        'approvals.deny': 'Deny',
        'approvals.submitting': 'Submitting…',
        'approvals.missingId': 'Missing request ID; resolve it from Codex directly.',
        'approvals.failed': 'Approval failed',

        'composer.aria': 'Message',
        'composer.placeholder': 'Message {name}…',
        'composer.placeholderGeneric': 'Message this Codex session…',
        'composer.send': 'Send',
        'composer.sending': 'Sending…',
        'composer.hint': 'Enter to send · Shift+Enter for a new line · picks a new turn or steers the active one',
        'composer.hintRunning': 'Turn running: send steers it, otherwise starts a new turn · Enter to send · Shift+Enter for a new line',
        'composer.empty': 'Message cannot be empty.',
        'composer.failed': 'Send failed',
        'composer.sentNew': 'Sent — a new turn started.',
        'composer.sentSteer': 'Sent — steered the active turn.',
        'composer.sent': 'Sent.',
        'composer.interruptedOk': 'Interrupt requested.',
        'composer.interruptedNone': 'No active turn to interrupt.',
        'composer.interruptFailed': 'Interrupt failed',

        'new.title': 'New Codex session',
        'new.subtitle': 'Pick a working directory and a first message; DSH starts a new Codex session.',
        'new.cwd': 'Working directory (cwd)',
        'new.cwdPlaceholder': '/path/to/project',
        'new.cwdHint': 'Default: {cwd}',
        'new.cwdRequired': 'Enter a working directory.',
        'new.message': 'First message',
        'new.messagePlaceholder': 'Describe what you want Codex to do…',
        'new.messageRequired': 'Enter a first message.',
        'new.start': 'Start session',
        'new.starting': 'Starting…',
        'new.cancel': 'Cancel',
        'new.close': 'Close new session panel',
        'new.failed': 'Could not start session',
        'new.created': 'New Codex session started.',
        'new.hint': 'Enter to start · Shift+Enter for a new line',

        'dispatch.title': 'Parallel dispatch',
        'dispatch.subtitle': 'One message goes to {n} selected sessions; each runs independently.',
        'dispatch.selected': 'Selected sessions',
        'dispatch.open': 'Open',
        'dispatch.remove': 'Deselect: {title}',
        'dispatch.placeholder': 'Message for {n} sessions…',
        'dispatch.send': 'Send to {n} sessions',
        'dispatch.sending': 'Sending to {n} sessions…',
        'dispatch.hint': 'Enter to send · Shift+Enter for a new line · each session picks a new turn or steers',
        'dispatch.empty': 'Message cannot be empty.',
        'dispatch.none': 'Select at least 2 sessions to dispatch in parallel.',
        'dispatch.noSessions': 'No selected sessions to dispatch.',
        'dispatch.failed': 'Parallel dispatch failed',
        'dispatch.sentAll': 'Sent to all {n} sessions.',
        'dispatch.summary': '{ok} succeeded, {failed} failed.',
        'dispatch.retryFailed': 'Retry failed ({n})',
        'dispatch.resultNew': 'Sent · new turn',
        'dispatch.resultSteer': 'Sent · steered',
        'dispatch.resultOk': 'Sent',
        'dispatch.missingResult': 'No result returned',
        'dispatch.perSessionError': 'Send failed: {message}',
      },
    };

    /** Substitute {name} placeholders exactly like ctx.locale.bind does. */
    function fillTemplate(template, params) {
      const text = typeof template === 'string' ? template : '';
      if (!params || typeof params !== 'object') return text;
      return text.replace(/\{(\w+)\}/g, (match, name) => (
        Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match
      ));
    }

    /** Offline translator used only when no injected translate seat exists. */
    function offlineTranslate(key, params) {
      const template = DICTS.en[key] || DICTS.zh[key] || String(key);
      return fillTemplate(template, params);
    }

    /**
     * Bind the locale service and never let a missing key reach React as an
     * exception or as "undefined": the locale runtime's fallback runs first,
     * then the local dictionaries (active language, then its twin), then the
     * key itself.
     */
    function makeTranslate(rawT, activeLocale) {
      return function translate(key, params) {
        const name = typeof key === 'string' ? key : String(key);
        let value;
        if (typeof rawT === 'function') {
          try {
            value = rawT(name, params);
          } catch (error) {
            value = undefined;
          }
        }
        if (typeof value === 'string' && value !== '' && value !== name) return value;
        let active = '';
        try {
          active = typeof activeLocale === 'function' ? String(activeLocale() || '') : '';
        } catch (error) {
          active = '';
        }
        const preferZh = active.toLowerCase().startsWith('zh');
        const order = preferZh ? ['zh', 'en'] : ['en', 'zh'];
        let template = name;
        for (const language of order) {
          const dict = DICTS[language];
          if (dict && typeof dict[name] === 'string') {
            template = dict[name];
            break;
          }
        }
        return fillTemplate(template, params);
      };
    }

    /* ----------------------------------------------------------------------
     * Defensive parsing and formatting helpers. Every Host field is treated
     * as untrusted input: malformed shapes are dropped or coerced, never
     * thrown on.
     * -------------------------------------------------------------------- */
    function isObject(value) {
      return value !== null && typeof value === 'object' && !Array.isArray(value);
    }

    function asString(value) {
      if (typeof value === 'string') return value;
      if (typeof value === 'number' && Number.isFinite(value)) return String(value);
      if (typeof value === 'boolean') return value ? 'true' : 'false';
      return '';
    }

    function toText(value) {
      if (value === null || value === undefined) return '';
      if (typeof value === 'string') return value;
      if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
      if (typeof value === 'object') {
        try {
          const json = JSON.stringify(value, null, 2);
          if (typeof json === 'string') return json;
        } catch (error) {
          /* fall through to String */
        }
        try {
          return String(value);
        } catch (error) {
          return '';
        }
      }
      return '';
    }

    /** Text content from a Codex text/content-part shape, falling back to plain text. */
    function textValue(value) {
      if (typeof value === 'string') return value;
      if (Array.isArray(value)) {
        return value.map((entry) => {
          if (typeof entry === 'string') return entry;
          if (isObject(entry)) return asString(entry.text != null ? entry.text : (entry.content != null ? entry.content : entry.value));
          return '';
        }).filter((entry) => entry !== '').join('\n');
      }
      if (isObject(value)) {
        const nested = value.text != null ? value.text : (value.content != null ? value.content : '');
        return typeof nested === 'string' ? nested : textValue(nested);
      }
      return asString(value);
    }

    function clipText(value, max, tail) {
      const limit = typeof max === 'number' && max > 0 ? max : MAX_TEXT;
      const text = toText(value);
      if (text.length <= limit) return { text, clipped: false };
      return { text: tail === true ? text.slice(-limit) : text.slice(0, limit), clipped: true };
    }

    /** Clip for display and append a localized truncation note when needed. */
    function clipForDisplay(value, t, max, tail) {
      const limit = typeof max === 'number' && max > 0 ? max : MAX_TEXT;
      const clipped = clipText(value, limit, tail === true);
      if (!clipped.clipped) return clipped.text;
      if (tail === true) return t('notice.clippedTail') + '\n' + clipped.text;
      return clipped.text + '\n' + t('notice.clipped');
    }

    function shortText(value, max) {
      const text = toText(value).replace(/\s+/g, ' ').trim();
      const limit = typeof max === 'number' && max > 0 ? max : 80;
      return text.length > limit ? text.slice(0, limit - 1) + '…' : text;
    }

    function toEpochMs(value) {
      if (typeof value === 'number' && Number.isFinite(value)) {
        if (value <= 0) return null;
        return value < 1e12 ? Math.trunc(value * 1000) : Math.trunc(value);
      }
      if (typeof value === 'string' && value.trim() !== '') {
        const numeric = Number(value);
        if (Number.isFinite(numeric)) return numeric < 1e12 ? Math.trunc(numeric * 1000) : Math.trunc(numeric);
        const parsed = Date.parse(value);
        return Number.isFinite(parsed) ? parsed : null;
      }
      return null;
    }

    function formatAbsolute(ms) {
      if (typeof ms !== 'number' || !Number.isFinite(ms)) return '';
      try {
        return new Date(ms).toLocaleString();
      } catch (error) {
        try {
          return new Date(ms).toISOString();
        } catch (inner) {
          return '';
        }
      }
    }

    /** Relative activity label; older than a week falls back to a date. */
    function formatRelative(ms, t, now) {
      if (typeof ms !== 'number' || !Number.isFinite(ms)) return '';
      const current = typeof now === 'number' ? now : Date.now();
      const diff = Math.max(0, current - ms);
      if (diff < 45 * 1000) return t('time.justNow');
      if (diff < 60 * 60 * 1000) return t('time.minutes', { n: Math.max(1, Math.round(diff / 60000)) });
      if (diff < 24 * 60 * 60 * 1000) return t('time.hours', { n: Math.max(1, Math.round(diff / 3600000)) });
      if (diff < 7 * 24 * 60 * 60 * 1000) return t('time.days', { n: Math.max(1, Math.round(diff / 86400000)) });
      try {
        return new Date(ms).toLocaleDateString(undefined, { year: 'numeric', month: '2-digit', day: '2-digit' });
      } catch (error) {
        return formatAbsolute(ms);
      }
    }

    /** Last two path segments, with a leading ellipsis when the path is deeper. */
    function shortCwd(cwd) {
      const raw = asString(cwd).trim();
      if (raw === '') return '';
      const normalized = raw.replace(/\\/g, '/');
      const parts = normalized.split('/').filter((part) => part !== '');
      if (parts.length <= 2) return normalized;
      return '…/' + parts.slice(-2).join('/');
    }

    function shortId(id) {
      const text = asString(id);
      if (text.length <= 12) return text;
      return text.slice(0, 8) + '…';
    }

    /** Text that never throws while being displayed in an error banner. */
    function safeErrorMessage(error) {
      if (error === null || error === undefined) return '';
      if (typeof error === 'string') return error;
      if (typeof error === 'number' || typeof error === 'boolean') return String(error);
      if (isObject(error)) {
        const message = asString(error.message);
        if (message !== '') return message;
        const code = asString(error.code);
        if (code !== '') return code;
        try {
          return JSON.stringify(error);
        } catch (inner) {
          return '';
        }
      }
      return toText(error);
    }

    function makeError(code, message, status) {
      const error = new Error(message || code || 'request failed');
      error.code = code || 'internal';
      if (typeof status === 'number') error.status = status;
      return error;
    }

    function isAbortError(error) {
      return Boolean(error) && (error.name === 'AbortError' || error.code === 20 || error.code === 'ABORT_ERR');
    }

    function isHidden() {
      return typeof document !== 'undefined' && document.hidden === true;
    }

    /**
     * One fetch wrapper for every route: same-origin credentials, no-store,
     * JSON POST bodies, `{ok:false,error:{code,message}}` decoding, HTML
     * login-page detection, and AbortError passthrough.
     */
    async function requestJson(path, options) {
      const opts = options || {};
      if (typeof fetch !== 'function') throw makeError('network_error', 'fetch is unavailable');
      const init = {
        method: opts.method || 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: {},
      };
      if (opts.signal) init.signal = opts.signal;
      if (opts.body !== undefined) {
        init.headers['content-type'] = 'application/json';
        init.body = JSON.stringify(opts.body);
      }
      let res;
      try {
        res = await fetch(API_BASE + path, init);
      } catch (error) {
        if (isAbortError(error)) throw error;
        throw makeError('network_error', safeErrorMessage(error));
      }
      let rawText = '';
      try {
        rawText = res && typeof res.text === 'function' ? await res.text() : '';
      } catch (error) {
        rawText = '';
      }
      let data = null;
      if (typeof rawText === 'string' && rawText !== '') {
        try {
          data = JSON.parse(rawText);
        } catch (error) {
          data = null;
        }
      }
      const status = res && typeof res.status === 'number' ? res.status : 0;
      const httpOk = Boolean(res) && res.ok !== false && !(status >= 400);
      const contentType = res && res.headers && typeof res.headers.get === 'function'
        ? String(res.headers.get('content-type') || '')
        : '';
      if (data === null && /text\/html/i.test(contentType) && httpOk) {
        // An auth-gated HTML page where JSON was expected: report it as an
        // authentication failure rather than an unreadable response.
        throw makeError('unauthorized', '', status);
      }
      if (!httpOk || (isObject(data) && data.ok === false)) {
        const payload = isObject(data) ? (isObject(data.error) ? data.error : data) : null;
        let code = payload ? asString(payload.code) : '';
        const message = payload ? asString(payload.message) : '';
        if (code === '') {
          if (status === 401 || status === 403) code = 'unauthorized';
          else if (data !== null && status === 404) code = 'not_found';
          else if (data !== null && status === 415) code = 'bad_request';
          else code = status > 0 ? 'http_' + status : 'internal';
        }
        throw makeError(code, message, status);
      }
      if (!isObject(data)) {
        throw makeError('bad_response', '', status);
      }
      return data;
    }

    const api = {
      state(signal) {
        return requestJson('/state?limit=' + STATE_LIMIT + '&archived=0', { signal });
      },
      thread(threadId, turns, signal, full) {
        const count = typeof turns === 'number' && turns > 0 ? Math.trunc(turns) : DEFAULT_TURNS;
        const suffix = full === true ? '&full=1' : '';
        return requestJson('/thread?id=' + encodeURIComponent(threadId) + '&turns=' + count + suffix, { signal });
      },
      send(threadId, text, mode, signal) {
        return requestJson('/send', { method: 'POST', body: { threadId, text, mode: mode || 'auto' }, signal });
      },
      sendBatch(targets, mode, signal) {
        return requestJson('/send-batch', { method: 'POST', body: { targets, mode: mode || 'auto' }, signal });
      },
      start(cwd, text, signal) {
        return requestJson('/start', { method: 'POST', body: { cwd, text }, signal });
      },
      interrupt(threadId, signal) {
        return requestJson('/interrupt', { method: 'POST', body: { threadId }, signal });
      },
      approval(requestId, decision, signal) {
        return requestJson('/approval', { method: 'POST', body: { requestId, decision }, signal });
      },
    };

    const SESSION_STATES = ['running', 'idle', 'not_loaded', 'error'];

    /** Normalize a `SessionSummary`; returns null when it carries no usable id. */
    function normalizeSession(raw) {
      if (!isObject(raw)) return null;
      const id = asString(raw.id != null ? raw.id : raw.threadId).trim();
      if (id === '') return null;
      const status = isObject(raw.status) ? raw.status : null;
      const statusType = status ? asString(status.type) : '';
      const activeFlags = status && Array.isArray(status.activeFlags)
        ? status.activeFlags.map((flag) => asString(flag)).filter((flag) => flag !== '')
        : [];
      const rawState = asString(raw.state);
      let state = SESSION_STATES.indexOf(rawState) >= 0 ? rawState : '';
      if (state === '') {
        if (statusType === 'active') state = 'running';
        else if (statusType === 'notLoaded') state = 'not_loaded';
        else if (statusType === 'systemError') state = 'error';
        else state = 'idle';
      }
      const running = raw.running === true || state === 'running' || statusType === 'active';
      if (running && state !== 'error') state = 'running';
      let loaded = raw.loaded === true;
      if (raw.loaded === undefined) loaded = state !== 'not_loaded';
      return {
        id,
        name: asString(raw.name),
        preview: asString(raw.preview),
        cwd: asString(raw.cwd),
        model: asString(raw.model),
        modelProvider: asString(raw.modelProvider),
        state,
        statusType,
        activeFlags,
        loaded,
        running,
        activeTurnId: asString(raw.activeTurnId) || null,
        createdAtMs: toEpochMs(raw.createdAt),
        updatedAtMs: toEpochMs(raw.updatedAt),
        source: asString(raw.source),
        parentThreadId: asString(raw.parentThreadId),
        gitBranch: asString(raw.gitBranch),
        gitSha: asString(raw.gitSha),
      };
    }

    /** Merge a thread's own summary over the last list snapshot. */
    function mergeSession(base, fresh) {
      if (!base) return fresh || null;
      if (!fresh) return base;
      const merged = Object.assign({}, base);
      const fields = ['id', 'name', 'preview', 'cwd', 'model', 'modelProvider', 'state', 'statusType', 'source', 'parentThreadId', 'gitBranch', 'gitSha'];
      for (const field of fields) {
        if (typeof fresh[field] === 'string' && fresh[field] !== '') merged[field] = fresh[field];
      }
      // The focused thread poll (1.2s) is fresher than the session list poll
      // (2.5s): its running/active/approval fields are authoritative, including
      // an empty activeFlags array after an approval is resolved or a turn ends.
      merged.activeFlags = Array.isArray(fresh.activeFlags) ? fresh.activeFlags.slice() : [];
      merged.loaded = fresh.loaded;
      merged.running = fresh.running === true;
      merged.activeTurnId = fresh.activeTurnId || null;
      merged.createdAtMs = fresh.createdAtMs != null ? fresh.createdAtMs : base.createdAtMs;
      merged.updatedAtMs = fresh.updatedAtMs != null ? fresh.updatedAtMs : base.updatedAtMs;
      return merged;
    }

    function normalizeApproval(raw) {
      if (!isObject(raw)) return null;
      const requestId = asString(raw.requestId != null ? raw.requestId : raw.id).trim();
      const kindRaw = asString(raw.kind).toLowerCase().replace(/[^a-z]/g, '');
      let kind = 'other';
      if (kindRaw === 'command') kind = 'command';
      else if (kindRaw === 'filechange') kind = 'fileChange';
      else if (kindRaw === 'permissions' || kindRaw === 'permission') kind = 'permissions';
      else if (kindRaw === 'userinput') kind = 'userInput';
      const approval = {
        requestId,
        threadId: asString(raw.threadId),
        turnId: asString(raw.turnId),
        method: asString(raw.method),
        kind,
        title: textValue(raw.title),
        detail: textValue(raw.detail),
        params: raw.params,
      };
      // An object carrying no request, thread, method, or text is noise: drop
      // it rather than rendering an unactionable card.
      if (approval.requestId === '' && approval.threadId === '' && approval.method === '' && approval.title === '' && approval.detail === '') {
        return null;
      }
      return approval;
    }

    function normalizeChanges(raw) {
      const changes = [];
      if (Array.isArray(raw)) {
        for (const entry of raw) {
          if (isObject(entry)) {
            changes.push({
              path: asString(entry.path != null ? entry.path : (entry.file != null ? entry.file : entry.filename)),
              kind: asString(entry.kind != null ? entry.kind : (entry.type != null ? entry.type : entry.status)),
            });
          } else if (typeof entry === 'string') {
            changes.push({ path: entry, kind: '' });
          }
        }
      } else if (isObject(raw)) {
        for (const key of Object.keys(raw)) {
          const value = raw[key];
          changes.push({ path: asString(key), kind: isObject(value) ? asString(value.kind != null ? value.kind : value.type) : asString(value) });
        }
      }
      return changes;
    }

    function normalizeReceivers(raw) {
      let source = [];
      if (Array.isArray(raw)) source = raw;
      else if (isObject(raw)) {
        if (Array.isArray(raw.receiverThreadIds)) source = raw.receiverThreadIds;
        else if (Array.isArray(raw.receiverThreads)) source = raw.receiverThreads;
      }
      const ids = [];
      for (const entry of source) {
        const id = isObject(entry) ? asString(entry.threadId != null ? entry.threadId : entry.id) : asString(entry);
        if (id !== '') ids.push(id);
      }
      return ids;
    }

    /** Normalize one Codex `ThreadItem` into the ItemView shapes from CONTRACT.md. */
    function normalizeItem(raw, index) {
      const fallbackId = 'item-' + index;
      if (!isObject(raw)) {
        return { id: fallbackId, type: 'other', label: '', summary: toText(raw) };
      }
      const id = asString(raw.id) || fallbackId;
      const type = asString(raw.type) || 'other';
      switch (type) {
        case 'userMessage':
          return { id, type: 'userMessage', text: textValue(raw.text) };
        case 'agentMessage':
          return { id, type: 'agentMessage', text: textValue(raw.text), phase: asString(raw.phase), live: raw.live === true };
        case 'reasoning':
          return { id, type: 'reasoning', summary: textValue(raw.summary), content: textValue(raw.content) };
        case 'commandExecution': {
          const exit = raw.exitCode;
          return {
            id,
            type: 'commandExecution',
            command: textValue(raw.command),
            cwd: asString(raw.cwd),
            status: asString(raw.status),
            exitCode: exit === null || exit === undefined || exit === '' ? '' : shortText(exit, 20),
            output: textValue(raw.output),
            live: raw.live === true,
          };
        }
        case 'fileChange':
          return { id, type: 'fileChange', status: asString(raw.status), changes: normalizeChanges(raw.changes) };
        case 'mcpToolCall':
          return {
            id,
            type: 'mcpToolCall',
            server: asString(raw.server),
            tool: asString(raw.tool != null ? raw.tool : raw.name),
            status: asString(raw.status),
            arguments: raw.arguments,
            result: raw.result,
          };
        case 'dynamicToolCall':
          return {
            id,
            type: 'dynamicToolCall',
            tool: asString(raw.tool != null ? raw.tool : raw.name),
            status: asString(raw.status),
            arguments: raw.arguments,
            output: raw.output,
          };
        case 'webSearch':
          return { id, type: 'webSearch', query: textValue(raw.query != null ? raw.query : raw.text) };
        case 'plan':
          return { id, type: 'plan', text: textValue(raw.text != null ? raw.text : raw.plan) };
        case 'collabAgentToolCall':
          return {
            id,
            type: 'collabAgentToolCall',
            tool: asString(raw.tool != null ? raw.tool : raw.name),
            status: asString(raw.status),
            receiverThreadIds: normalizeReceivers(raw),
            agentsStates: raw.agentsStates,
          };
        case 'contextCompaction':
          return {
            id,
            type: 'contextCompaction',
            summary: textValue(raw.summary != null ? raw.summary : (raw.text != null ? raw.text : raw.reason)),
          };
        default: {
          const label = asString(raw.label != null ? raw.label : (raw.title != null ? raw.title : raw.type));
          // The Host folds `contextCompaction` into the generic `other` shape
          // with label `contextCompaction`; keep the dedicated compaction row.
          if (label === 'contextCompaction') {
            const summary = toText(raw.summary !== undefined ? raw.summary : '');
            return {
              id,
              type: 'contextCompaction',
              summary: summary.trim().toLowerCase() === 'context compacted' ? '' : summary,
            };
          }
          let summary = '';
          if (raw.summary !== undefined) summary = toText(raw.summary);
          else if (raw.text !== undefined) summary = toText(raw.text);
          else if (raw.message !== undefined) summary = toText(raw.message);
          else {
            const rest = {};
            for (const key of Object.keys(raw)) {
              if (key === 'id' || key === 'type' || key === 'label' || key === 'title') continue;
              rest[key] = raw[key];
            }
            summary = Object.keys(rest).length > 0 ? toText(rest) : '';
          }
          return {
            id,
            type: 'other',
            label,
            summary,
          };
        }
      }
    }

    function normalizeTurn(raw, index) {
      if (!isObject(raw)) return null;
      const rawStatus = asString(raw.status);
      const status = ['inProgress', 'completed', 'interrupted', 'failed'].indexOf(rawStatus) >= 0 ? rawStatus : (rawStatus || 'completed');
      let error = '';
      if (isObject(raw.error)) error = asString(raw.error.message != null ? raw.error.message : raw.error.code);
      else if (raw.error !== undefined && raw.error !== null) error = toText(raw.error);
      const rawItems = Array.isArray(raw.items) ? raw.items : [];
      // The Host bounds the payload and protects user/agent messages; never
      // slice again here, or a long turn would lose the user's prompt.
      const items = rawItems.map((rawItem, i) => normalizeItem(rawItem, i));
      const omittedItems = Math.max(0, Math.trunc(Number(raw.omittedItems)) || 0);
      const totalItems = Math.max(items.length, Math.trunc(Number(raw.totalItems)) || 0);
      return {
        id: asString(raw.id) || 'turn-' + index,
        index,
        status,
        startedAtMs: toEpochMs(raw.startedAt),
        completedAtMs: toEpochMs(raw.completedAt),
        error,
        items,
        omittedItems,
        totalItems,
        clipped: omittedItems > 0,
      };
    }

    function normalizeThreadResponse(raw) {
      const source = isObject(raw) ? raw : {};
      let truncated = source.truncated === true;
      const thread = normalizeSession(source.thread);
      const rawTurns = Array.isArray(source.turns) ? source.turns : [];
      let turns = [];
      let turnStart = 0;
      if (rawTurns.length > MAX_TURNS) {
        turnStart = rawTurns.length - MAX_TURNS;
        truncated = true;
      }
      for (let i = turnStart; i < rawTurns.length; i += 1) {
        const turn = normalizeTurn(rawTurns[i], i);
        if (turn) {
          if (turn.clipped) truncated = true;
          turns.push(turn);
        }
      }
      const pendingApprovals = [];
      if (Array.isArray(source.pendingApprovals)) {
        for (const entry of source.pendingApprovals) {
          const approval = normalizeApproval(entry);
          if (approval) pendingApprovals.push(approval);
        }
      }
      return { thread, turns, pendingApprovals, truncated };
    }

    function normalizeStateResponse(raw) {
      const source = isObject(raw) ? raw : {};
      const sessions = [];
      const seen = new Set();
      if (Array.isArray(source.sessions)) {
        for (const entry of source.sessions) {
          const session = normalizeSession(entry);
          if (session && !seen.has(session.id)) {
            seen.add(session.id);
            sessions.push(session);
          }
        }
      }
      const pendingApprovals = [];
      if (Array.isArray(source.pendingApprovals)) {
        for (const entry of source.pendingApprovals) {
          const approval = normalizeApproval(entry);
          if (approval) pendingApprovals.push(approval);
        }
      }
      const rawStatus = isObject(source.status) ? source.status : {};
      let activeThreads = 0;
      const rawActive = rawStatus.activeThreads;
      if (typeof rawActive === 'number' && Number.isFinite(rawActive)) activeThreads = Math.max(0, Math.trunc(rawActive));
      else if (Array.isArray(rawActive)) activeThreads = rawActive.length;
      else if (typeof rawActive === 'string' && /^\d+$/.test(rawActive)) activeThreads = Number(rawActive);
      const rawDefaults = isObject(source.defaults) ? source.defaults : {};
      const readTurnsRaw = Number.parseInt(String(rawDefaults.readTurns == null ? '' : rawDefaults.readTurns), 10);
      const readTurns = Number.isFinite(readTurnsRaw) && readTurnsRaw > 0 ? Math.min(100, readTurnsRaw) : DEFAULT_TURNS;
      const warnings = [];
      if (Array.isArray(source.warnings)) {
        for (const entry of source.warnings) {
          const text = shortText(typeof entry === 'string' ? entry : toText(entry), 400);
          if (text !== '') warnings.push(text);
        }
      }
      return {
        sessions,
        pendingApprovals,
        status: {
          ready: rawStatus.ready === true,
          known: source.status !== undefined,
          codexPath: asString(rawStatus.codexPath),
          activeThreads,
        },
        defaults: {
          defaultCwd: asString(rawDefaults.defaultCwd),
          readTurns,
        },
        warnings,
      };
    }

    /* ----------------------------------------------------------------------
     * Error presentation: map host codes onto localized text, keeping the
     * host's bounded message as the detail.
     * -------------------------------------------------------------------- */
    function describeError(error, t) {
      const source = isObject(error) ? error : {};
      const code = asString(source.code) || 'generic';
      const detail = safeErrorMessage(error).trim();
      const status = typeof source.status === 'number' ? source.status : 0;
      if (code === 'network_error') return { title: t('error.network'), detail: '' };
      if (code === 'unauthorized' || code === 'forbidden') return { title: t('error.unauthorized'), detail: '' };
      if (code === 'not_ready') return { title: t('error.notReady'), detail };
      if (code === 'not_found') return { title: t('error.notFound'), detail };
      if (code === 'bad_request') return { title: t('error.badRequest'), detail };
      if (code === 'busy') return { title: t('error.busy'), detail };
      if (code === 'codex_error') return { title: t('error.codex'), detail };
      if (code === 'internal') return { title: t('error.internal'), detail };
      if (code === 'bad_response') return { title: t('error.badResponse'), detail };
      if (/^http_\d+$/.test(code)) {
        const parsed = Number.parseInt(code.slice(5), 10);
        return { title: t('error.http', { status: Number.isFinite(parsed) ? parsed : status }), detail };
      }
      if (status > 0) return { title: t('error.http', { status }), detail };
      return { title: t('error.generic'), detail };
    }

    /** One-line error text for inline rows, notices, and approval cards. */
    function errorMessage(error, t) {
      const description = describeError(error, t);
      if (description.detail && description.detail !== description.title) {
        return description.title + ' · ' + description.detail;
      }
      return description.title;
    }

    /** Per-target error from send-batch: a string or `{code,message}`. */
    function targetErrorText(error, t) {
      if (typeof error === 'string') return error.trim() !== '' ? error : t('error.generic');
      if (isObject(error)) {
        const message = asString(error.message).trim();
        const code = asString(error.code).trim();
        if (message !== '') {
          const description = describeError({ code, message }, t);
          return description.detail && description.detail !== description.title
            ? description.title + ' · ' + description.detail
            : description.title;
        }
        if (code !== '') return describeError({ code, message: '' }, t).title;
      }
      return t('error.generic');
    }

    function sessionTitle(session, t) {
      if (!session) return t('list.unknownTitle');
      const name = asString(session.name).replace(/\s+/g, ' ').trim();
      if (name !== '') return name;
      const preview = asString(session.preview).replace(/\s+/g, ' ').trim();
      if (preview !== '') return shortText(preview, 90);
      return t('list.unknownTitle');
    }

    function sessionPreview(session, t) {
      if (!session) return '';
      const preview = asString(session.preview).replace(/\s+/g, ' ').trim();
      const title = sessionTitle(session, t);
      if (preview === '' || preview === title) return '';
      return preview;
    }

    function describeSession(session) {
      if (!session) return { tone: 'idle', pulse: false, key: 'unknown' };
      const flags = Array.isArray(session.activeFlags) ? session.activeFlags.map((flag) => flag.toLowerCase()) : [];
      if (flags.some((flag) => flag.indexOf('approval') >= 0 || flag.indexOf('permission') >= 0)) {
        return { tone: 'warn', pulse: true, key: 'waitingApproval' };
      }
      if (flags.some((flag) => flag.indexOf('input') >= 0)) {
        return { tone: 'warn', pulse: true, key: 'waitingInput' };
      }
      if (session.running || session.state === 'running') return { tone: 'success', pulse: true, key: 'running' };
      if (session.state === 'error') return { tone: 'error', pulse: false, key: 'error' };
      if (session.state === 'not_loaded') return { tone: 'idle', pulse: false, key: 'notLoaded' };
      if (session.state === 'idle') return { tone: 'idle', pulse: false, key: 'idle' };
      return { tone: 'idle', pulse: false, key: 'unknown' };
    }

    function sessionStatusLabel(key, t) {
      switch (key) {
        case 'running': return t('status.running');
        case 'waitingApproval': return t('status.waitingApproval');
        case 'waitingInput': return t('status.waitingInput');
        case 'idle': return t('status.idle');
        case 'notLoaded': return t('status.notLoaded');
        case 'error': return t('status.error');
        default: return t('status.unknown');
      }
    }

    function toolStatusInfo(status, t) {
      const raw = asString(status);
      const key = raw.toLowerCase().replace(/[^a-z]/g, '');
      if (key === '') return null;
      if (['inprogress', 'running', 'active', 'started'].indexOf(key) >= 0) {
        return { tone: 'success', pulse: true, label: t('tool.inProgress') };
      }
      if (['pending', 'queued', 'waiting'].indexOf(key) >= 0) {
        return { tone: 'idle', pulse: false, label: t('tool.pending') };
      }
      if (['completed', 'complete', 'done', 'success', 'succeeded', 'ok'].indexOf(key) >= 0) {
        return { tone: 'success', pulse: false, label: t('tool.completed') };
      }
      if (['failed', 'error', 'errored'].indexOf(key) >= 0) {
        return { tone: 'error', pulse: false, label: t('tool.failed') };
      }
      if (['declined', 'denied', 'rejected'].indexOf(key) >= 0) {
        return { tone: 'warn', pulse: false, label: t('tool.declined') };
      }
      if (['cancelled', 'canceled', 'interrupted', 'aborted'].indexOf(key) >= 0) {
        return { tone: 'warn', pulse: false, label: t('tool.cancelled') };
      }
      return { tone: 'idle', pulse: false, label: raw };
    }

    function turnStatusInfo(status, t) {
      switch (asString(status)) {
        case 'inProgress': return { tone: 'success', pulse: true, label: t('turn.inProgress') };
        case 'interrupted': return { tone: 'warn', pulse: false, label: t('turn.interrupted') };
        case 'failed': return { tone: 'error', pulse: false, label: t('turn.failed') };
        case 'completed': return null;
        default: {
          const raw = asString(status);
          return raw === '' ? null : { tone: 'idle', pulse: false, label: raw };
        }
      }
    }

    function phaseLabel(phase, t) {
      const raw = asString(phase);
      if (raw === '') return '';
      const key = raw.toLowerCase().replace(/[^a-z]/g, '');
      if (key === 'final' || key === 'finalanswer') return t('item.phaseFinal');
      if (key === 'commentary') return t('item.phaseCommentary');
      return raw;
    }

    function changeKindInfo(kind, t) {
      const raw = asString(kind);
      const key = raw.toLowerCase().replace(/[^a-z]/g, '');
      if (key === '') return { tone: 'idle', label: t('change.other') };
      if (['add', 'added', 'create', 'created', 'new'].indexOf(key) >= 0) return { tone: 'success', label: t('change.add') };
      if (['delete', 'deleted', 'remove', 'removed'].indexOf(key) >= 0) return { tone: 'error', label: t('change.delete') };
      if (['update', 'updated', 'modify', 'modified', 'edit', 'edited'].indexOf(key) >= 0) return { tone: 'warn', label: t('change.update') };
      if (['rename', 'renamed', 'move', 'moved'].indexOf(key) >= 0) return { tone: 'idle', label: t('change.rename') };
      return { tone: 'idle', label: raw };
    }

    function approvalKindLabel(kind, t) {
      switch (kind) {
        case 'command': return t('approvals.kind.command');
        case 'fileChange': return t('approvals.kind.fileChange');
        case 'permissions': return t('approvals.kind.permissions');
        case 'userInput': return t('approvals.kind.userInput');
        default: return t('approvals.kind.other');
      }
    }

    /** Whether a JSON-ish payload has anything worth showing in details. */
    function jsonBlock(value, max) {
      if (value === undefined || value === null) return '';
      if (typeof value === 'string') return value.trim() === '' ? '' : clipText(value, typeof max === 'number' ? max : MAX_JSON).text;
      if (typeof value === 'object') {
        try {
          if (!Array.isArray(value) && Object.keys(value).length === 0) return '';
        } catch (error) {
          /* fall through */
        }
      }
      return clipText(value, typeof max === 'number' ? max : MAX_JSON).text;
    }

    function readRecentCwds() {
      try {
        if (typeof localStorage === 'undefined') return [];
        const raw = localStorage.getItem(RECENT_CWDS_KEY);
        if (!raw) return [];
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) return [];
        const result = [];
        for (const entry of parsed) {
          if (typeof entry === 'string' && entry.trim() !== '' && result.indexOf(entry) < 0) result.push(entry);
          if (result.length >= MAX_RECENT_CWDS) break;
        }
        return result;
      } catch (error) {
        return [];
      }
    }

    function writeRecentCwds(list) {
      try {
        if (typeof localStorage !== 'undefined') localStorage.setItem(RECENT_CWDS_KEY, JSON.stringify(list));
      } catch (error) {
        /* storage is a convenience only */
      }
    }

    /* ----------------------------------------------------------------------
     * Self-contained SVG icons (currentColor only; no image assets).
     * -------------------------------------------------------------------- */
    function svgProps(size, extra) {
      const edge = typeof size === 'number' && size > 0 ? size : 16;
      return Object.assign({
        width: edge,
        height: edge,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.6,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
        focusable: 'false',
      }, extra || {});
    }

    /** Sidebar panel glyph: a small terminal window with a prompt. */
    function CodexSessionsIcon(props) {
      const source = props || {};
      const size = typeof source.size === 'number' && source.size > 0 ? source.size : 20;
      return h('svg', svgProps(size, { strokeWidth: source.active ? 1.8 : 1.6 }),
        h('rect', { x: 3.25, y: 4.25, width: 17.5, height: 15.5, rx: 3 }),
        h('path', { d: 'M7.4 9.2l3 2.9-3 2.9' }),
        h('path', { d: 'M13.2 15h3.6' }));
    }

    function IconSearch(props) {
      const size = props && props.size;
      return h('svg', svgProps(size, null),
        h('circle', { cx: 11, cy: 11, r: 6.4 }),
        h('path', { d: 'M16.2 16.2L20.4 20.4' }));
    }

    function IconRefresh(props) {
      const size = props && props.size;
      return h('svg', svgProps(size, null),
        h('path', { d: 'M20 11a8 8 0 0 0-14.3-4.9L4 8' }),
        h('path', { d: 'M4 4v4h4' }),
        h('path', { d: 'M4 13a8 8 0 0 0 14.3 4.9L20 16' }),
        h('path', { d: 'M20 20v-4h-4' }));
    }

    function IconPlus(props) {
      const size = props && props.size;
      return h('svg', svgProps(size, null),
        h('path', { d: 'M12 5v14' }),
        h('path', { d: 'M5 12h14' }));
    }

    function IconClose(props) {
      const size = props && props.size;
      return h('svg', svgProps(size, null),
        h('path', { d: 'M6 6l12 12' }),
        h('path', { d: 'M18 6L6 18' }));
    }

    function IconWarning(props) {
      const size = props && props.size;
      return h('svg', svgProps(size, null),
        h('path', { d: 'M12 4.2l8.6 15H3.4z' }),
        h('path', { d: 'M12 9.6v4.4' }),
        h('path', { d: 'M12 16.9h.01' }));
    }

    function IconLock(props) {
      const size = props && props.size;
      return h('svg', svgProps(size, null),
        h('rect', { x: 5, y: 10.4, width: 14, height: 9.6, rx: 2.2 }),
        h('path', { d: 'M8.4 10.4V8a3.6 3.6 0 0 1 7.2 0v2.4' }),
        h('path', { d: 'M12 14.4v2.2' }));
    }

    function IconStop(props) {
      const size = props && props.size;
      return h('svg', svgProps(size, null),
        h('circle', { cx: 12, cy: 12, r: 8.2 }),
        h('rect', { x: 9.2, y: 9.2, width: 5.6, height: 5.6, rx: 1 }));
    }

    function IconSend(props) {
      const size = props && props.size;
      return h('svg', svgProps(size, null),
        h('path', { d: 'M21 3L10.2 13.8' }),
        h('path', { d: 'M21 3l-6.8 18-3.9-7.2L3 9.9z' }));
    }

    function IconCopy(props) {
      const size = props && props.size;
      return h('svg', svgProps(size, null),
        h('rect', { x: 4.2, y: 8.2, width: 11.6, height: 11.6, rx: 2.2 }),
        h('path', { d: 'M8.2 8.2V6.2a2 2 0 0 1 2-2h7.6a2 2 0 0 1 2 2v7.6a2 2 0 0 1-2 2h-2' }));
    }

    function IconCheck(props) {
      const size = props && props.size;
      return h('svg', svgProps(size, null), h('path', { d: 'M5 12.6l4.4 4.4L19 7.4' }));
    }

    function IconChevronLeft(props) {
      const size = props && props.size;
      return h('svg', svgProps(size, null), h('path', { d: 'M14.5 5.5L8 12l6.5 6.5' }));
    }

    function IconChevronRight(props) {
      const size = props && props.size;
      return h('svg', svgProps(size, null), h('path', { d: 'M9.5 5.5L16 12l-6.5 6.5' }));
    }

    function IconChevronDown(props) {
      const size = props && props.size;
      return h('svg', svgProps(size, null), h('path', { d: 'M6 9.5l6 6 6-6' }));
    }

    function IconFolder(props) {
      const size = props && props.size;
      return h('svg', svgProps(size, null),
        h('path', { d: 'M3.5 7.6a2 2 0 0 1 2-2h4.2l2 2h6.8a2 2 0 0 1 2 2v7.8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z' }));
    }

    function IconClock(props) {
      const size = props && props.size;
      return h('svg', svgProps(size, null),
        h('circle', { cx: 12, cy: 12, r: 8.2 }),
        h('path', { d: 'M12 7.4V12l3.1 2' }));
    }

    function IconTerminal(props) {
      const size = props && props.size;
      return h('svg', svgProps(size, null),
        h('rect', { x: 3.4, y: 4.4, width: 17.2, height: 15.2, rx: 2.6 }),
        h('path', { d: 'M7.4 9.6l3 2.9-3 2.9' }),
        h('path', { d: 'M13 15h3.6' }));
    }

    function IconFile(props) {
      const size = props && props.size;
      return h('svg', svgProps(size, null),
        h('path', { d: 'M7 3.4h6.2l3.8 3.9V20a.6.6 0 0 1-.6.6H7a.6.6 0 0 1-.6-.6V4a.6.6 0 0 1 .6-.6z' }),
        h('path', { d: 'M13.2 3.4v4h3.8' }));
    }

    function IconTool(props) {
      const size = props && props.size;
      return h('svg', svgProps(size, null),
        h('path', { d: 'M14.6 6.4a4 4 0 0 0-5.1 5L4 16.9l3.1 3.1 5.5-5.5a4 4 0 0 0 5-5.1l-2.5 2.5-3-3z' }));
    }

    function IconWeb(props) {
      const size = props && props.size;
      return h('svg', svgProps(size, null),
        h('circle', { cx: 12, cy: 12, r: 8.4 }),
        h('path', { d: 'M3.6 12h16.8' }),
        h('path', { d: 'M12 3.6c2.5 2.3 3.9 5.2 3.9 8.4s-1.4 6.1-3.9 8.4c-2.5-2.3-3.9-5.2-3.9-8.4s1.4-6.1 3.9-8.4z' }));
    }

    function IconPlan(props) {
      const size = props && props.size;
      return h('svg', svgProps(size, null),
        h('path', { d: 'M8.4 6.4h11.2' }),
        h('path', { d: 'M8.4 12h11.2' }),
        h('path', { d: 'M8.4 17.6h11.2' }),
        h('path', { d: 'M4.2 6.4h.01' }),
        h('path', { d: 'M4.2 12h.01' }),
        h('path', { d: 'M4.2 17.6h.01' }));
    }

    function IconAgents(props) {
      const size = props && props.size;
      return h('svg', svgProps(size, null),
        h('circle', { cx: 9, cy: 8, r: 3 }),
        h('path', { d: 'M3.6 19a5.4 5.4 0 0 1 10.8 0' }),
        h('circle', { cx: 17, cy: 9, r: 2.4 }),
        h('path', { d: 'M15.8 13.6a4.2 4.2 0 0 1 4.6 4.2' }));
    }

    function IconSparkle(props) {
      const size = props && props.size;
      return h('svg', svgProps(size, null),
        h('path', { d: 'M12 3.4l1.7 4.9 4.9 1.7-4.9 1.7L12 16.6l-1.7-4.9-4.9-1.7 4.9-1.7z' }),
        h('path', { d: 'M18.6 15.6l.7 1.9 1.9.7-1.9.7-.7 1.9-.7-1.9-1.9-.7 1.9-.7z' }));
    }

    function IconCompress(props) {
      const size = props && props.size;
      return h('svg', svgProps(size, null),
        h('path', { d: 'M9.4 4.2v5.2H4.2' }),
        h('path', { d: 'M14.6 4.2v5.2h5.2' }),
        h('path', { d: 'M9.4 19.8v-5.2H4.2' }),
        h('path', { d: 'M14.6 19.8v-5.2h5.2' }));
    }

    /* ----------------------------------------------------------------------
     * Theme CSS. Rendered as a <style> child of the page root so the module
     * writes no DOM outside its component. Only --dsw-alias-* tokens from
     * CONTRACT.md carry color; tints are color-mix() of those same tokens.
     * Every class is prefixed dcs-.
     * -------------------------------------------------------------------- */
    const STYLE_CSS = `
.dcs-root {
  --dcs-radius-lg: 12px;
  --dcs-radius-md: 10px;
  --dcs-radius-sm: 8px;
  --dcs-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace;
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
  font-size: 14px;
  line-height: 1.6;
}
.dcs-root *,
.dcs-root *::before,
.dcs-root *::after { box-sizing: border-box; }
.dcs-root button,
.dcs-root input,
.dcs-root textarea { font: inherit; color: inherit; }
.dcs-root button { cursor: pointer; }
.dcs-root button:disabled { cursor: default; }
.dcs-root code,
.dcs-root pre { font-family: var(--dcs-mono); }
.dcs-root :focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }

.dcs-sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}
.dcs-icon { display: inline-flex; align-items: center; justify-content: center; flex: none; }
.dcs-icon-spin { display: inline-flex; align-items: center; justify-content: center; animation: dcs-spin 0.9s linear infinite; }
.dcs-spinner {
  display: inline-block;
  width: 14px;
  height: 14px;
  flex: none;
  border-radius: 999px;
  border: 1.5px solid color-mix(in srgb, var(--dsw-alias-label-secondary) 30%, transparent);
  border-top-color: var(--dsw-alias-label-secondary);
  animation: dcs-spin 0.8s linear infinite;
}
@keyframes dcs-spin { to { transform: rotate(360deg); } }
@keyframes dcs-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.35; }
}
@media (prefers-reduced-motion: reduce) {
  .dcs-spinner, .dcs-icon-spin { animation: none; }
  .dcs-dot[data-pulse="true"] { animation: none; }
}

/* Buttons and pills */
.dcs-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 32px;
  padding: 0 12px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: var(--dcs-radius-md);
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font-size: 13px;
  line-height: 20px;
  font-weight: 500;
  white-space: nowrap;
  transition: background-color 0.15s, border-color 0.15s, color 0.15s, opacity 0.15s;
}
.dcs-btn[data-variant="primary"] {
  background: var(--dsw-alias-brand-primary);
  color: var(--dsw-alias-bg-base);
  border-color: transparent;
}
.dcs-btn[data-variant="ghost"] {
  border-color: transparent;
  color: var(--dsw-alias-label-secondary);
}
.dcs-btn[data-variant="danger"] {
  color: var(--dsw-alias-state-error-primary);
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 32%, transparent);
}
.dcs-btn[data-variant="warn"] {
  color: var(--dsw-alias-label-primary);
  border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 45%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 12%, transparent);
}
.dcs-btn[data-size="sm"] {
  height: 28px;
  padding: 0 10px;
  border-radius: var(--dcs-radius-sm);
  font-size: 12px;
  line-height: 18px;
}
.dcs-btn[data-size="icon"] { width: 32px; padding: 0; }
.dcs-btn[data-size="icon-sm"] { width: 28px; height: 28px; padding: 0; border-radius: var(--dcs-radius-sm); }
.dcs-btn:disabled { opacity: 0.5; }
@media (hover: hover) {
  .dcs-btn:hover:not(:disabled) { background: color-mix(in srgb, var(--dsw-alias-label-primary) 6%, transparent); }
  .dcs-btn[data-variant="primary"]:hover:not(:disabled) {
    background: color-mix(in srgb, var(--dsw-alias-brand-primary) 88%, var(--dsw-alias-bg-base));
  }
  .dcs-btn[data-variant="ghost"]:hover:not(:disabled) { color: var(--dsw-alias-label-primary); }
  .dcs-btn[data-variant="danger"]:hover:not(:disabled) {
    background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent);
  }
  .dcs-btn[data-variant="warn"]:hover:not(:disabled) {
    background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 18%, transparent);
  }
}

.dcs-dot {
  display: inline-block;
  width: 8px;
  height: 8px;
  flex: none;
  border-radius: 999px;
  background: var(--dsw-alias-state-idle-primary);
}
.dcs-dot[data-tone="success"] { background: var(--dsw-alias-state-success-primary); }
.dcs-dot[data-tone="warn"] { background: var(--dsw-alias-state-warn-primary); }
.dcs-dot[data-tone="error"] { background: var(--dsw-alias-state-error-primary); }
.dcs-dot[data-tone="idle"] { background: var(--dsw-alias-state-idle-primary); }
.dcs-dot[data-pulse="true"] { animation: dcs-pulse 1.5s ease-in-out infinite; }

.dcs-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex: none;
  height: 20px;
  padding: 0 7px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: 999px;
  font-size: 11px;
  line-height: 16px;
  font-weight: 500;
  white-space: nowrap;
  color: var(--dsw-alias-label-secondary);
  background: transparent;
}
.dcs-pill[data-tone="success"] {
  color: var(--dsw-alias-state-success-primary);
  border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 28%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 10%, transparent);
}
.dcs-pill[data-tone="warn"] {
  color: var(--dsw-alias-state-warn-primary);
  border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 32%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 12%, transparent);
}
.dcs-pill[data-tone="error"] {
  color: var(--dsw-alias-state-error-primary);
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 28%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent);
}
.dcs-pill[data-tone="idle"] {
  color: var(--dsw-alias-label-secondary);
  border-color: var(--dsw-alias-border-l2);
  background: color-mix(in srgb, var(--dsw-alias-label-secondary) 8%, transparent);
}
.dcs-live {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11px;
  line-height: 16px;
  font-weight: 500;
  color: var(--dsw-alias-state-success-primary);
  white-space: nowrap;
}
.dcs-muted { color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; }

/* Header */
.dcs-header {
  flex: none;
  padding: 28px clamp(16px, 3vw, 32px) 14px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-base);
}
[data-platform="darwin"] .dcs-header {
  padding-top: calc(28px + var(--dsh-frame-top-clearance, 0px));
}
.dcs-header-inner {
  display: flex;
  flex-direction: column;
  gap: 12px;
  width: 100%;
  max-width: 1480px;
  margin: 0 auto;
}
.dcs-header-main {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px 16px;
}

.dcs-heading { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 10px; min-width: 0; }
.dcs-title { margin: 0; font-size: 20px; line-height: 28px; font-weight: 500; }
.dcs-ready {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
  white-space: nowrap;
}
.dcs-header-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }

.dcs-search {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  max-width: 560px;
  height: 36px;
  padding: 0 8px 0 10px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: var(--dcs-radius-md);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  transition: border-color 0.15s;
}
.dcs-search:focus-within { border-color: var(--dsw-alias-brand-primary); }
.dcs-search input {
  flex: 1;
  min-width: 0;
  height: 100%;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font-size: 13px;
  outline: none;
}
.dcs-search input::placeholder { color: var(--dsw-alias-label-secondary); opacity: 0.8; }
.dcs-search-clear {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  flex: none;
  padding: 0;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
}
@media (hover: hover) {
  .dcs-search-clear:hover { background: color-mix(in srgb, var(--dsw-alias-label-primary) 8%, transparent); color: var(--dsw-alias-label-primary); }
}

/* Notices (errors, warnings, operation feedback) */
.dcs-notices { display: flex; flex-direction: column; gap: 6px; }
.dcs-pane-notice { flex: none; padding: 8px 10px 0; }
.dcs-notice {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 8px 10px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: var(--dcs-radius-md);
  background: color-mix(in srgb, var(--dsw-alias-label-primary) 4%, transparent);
  color: var(--dsw-alias-label-primary);
  font-size: 12px;
  line-height: 18px;
  min-width: 0;
}
.dcs-notice[data-tone="error"] {
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 36%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 8%, transparent);
}
.dcs-notice[data-tone="warn"] {
  border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 36%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 10%, transparent);
}
.dcs-notice[data-tone="success"] {
  border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 32%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 9%, transparent);
}
.dcs-notice-icon { display: inline-flex; flex: none; margin-top: 2px; color: var(--dsw-alias-label-secondary); }
.dcs-notice[data-tone="error"] .dcs-notice-icon { color: var(--dsw-alias-state-error-primary); }
.dcs-notice[data-tone="warn"] .dcs-notice-icon { color: var(--dsw-alias-state-warn-primary); }
.dcs-notice[data-tone="success"] .dcs-notice-icon { color: var(--dsw-alias-state-success-primary); }
.dcs-notice-body { display: flex; flex: 1; flex-direction: column; gap: 1px; min-width: 0; }
.dcs-notice-title { font-weight: 500; overflow-wrap: anywhere; }
.dcs-notice-detail { color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.dcs-notice-action { flex: none; align-self: center; }
.dcs-notice-dismiss {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  flex: none;
  padding: 0;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
}
@media (hover: hover) {
  .dcs-notice-dismiss:hover { background: color-mix(in srgb, var(--dsw-alias-label-primary) 8%, transparent); color: var(--dsw-alias-label-primary); }
}

/* Approvals tray */
.dcs-approvals {
  flex: none;
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-height: 42vh;
  overflow-y: auto;
  padding: 10px clamp(16px, 3vw, 32px);
  border-bottom: 0.5px solid var(--dsw-alias-border-l1);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 7%, var(--dsw-alias-bg-base));
}
.dcs-approvals-inner {
  display: flex;
  flex-direction: column;
  gap: 8px;
  width: 100%;
  max-width: 1480px;
  margin: 0 auto;
}
.dcs-approvals-head { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px; }
.dcs-approvals-title {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  margin: 0;
  font-size: 13px;
  line-height: 20px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
.dcs-approvals-title .dcs-icon { color: var(--dsw-alias-state-warn-primary); }
.dcs-approvals-count { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.dcs-approval {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border: 0.5px solid color-mix(in srgb, var(--dsw-alias-state-warn-primary) 38%, transparent);
  border-radius: var(--dcs-radius-lg);
  background: var(--dsw-alias-bg-layer-1);
  min-width: 0;
}
.dcs-approval-head { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px; min-width: 0; }
.dcs-approval-tag {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: none;
  height: 20px;
  padding: 0 7px;
  border-radius: 999px;
  border: 0.5px solid color-mix(in srgb, var(--dsw-alias-state-warn-primary) 42%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 14%, transparent);
  color: var(--dsw-alias-label-primary);
  font-size: 11px;
  line-height: 16px;
  font-weight: 500;
  white-space: nowrap;
}
.dcs-approval-title { font-size: 14px; line-height: 20px; font-weight: 500; overflow-wrap: anywhere; min-width: 0; flex: 1 1 180px; }
.dcs-approval-detail { margin: 0; font-size: 13px; line-height: 1.55; color: var(--dsw-alias-label-primary); white-space: pre-wrap; overflow-wrap: anywhere; }
.dcs-approval-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-secondary); min-width: 0; }
.dcs-approval-meta code { font-size: 11px; overflow-wrap: anywhere; }
.dcs-approval-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.dcs-approval-error { display: flex; align-items: flex-start; gap: 6px; font-size: 12px; line-height: 18px; color: var(--dsw-alias-state-error-primary); overflow-wrap: anywhere; }
.dcs-linkbtn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 22px;
  padding: 0 6px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
  line-height: 18px;
}
@media (hover: hover) {
  .dcs-linkbtn:hover { background: color-mix(in srgb, var(--dsw-alias-label-primary) 8%, transparent); color: var(--dsw-alias-label-primary); }
}

/* Body and panes */
.dcs-body {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: minmax(280px, 348px) minmax(0, 1fr);
  gap: 16px;
  width: 100%;
  max-width: 1480px;
  margin: 0 auto;
  padding: 16px clamp(16px, 3vw, 32px) 20px;
}
.dcs-pane {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: var(--dcs-radius-lg);
  background: var(--dsw-alias-bg-layer-1);
}
.dcs-listpane { min-height: 0; }
.dcs-rightpane { min-height: 0; }

/* Session list */
.dcs-list-head {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 10px 8px 12px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l1);
}
.dcs-list-count { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.dcs-check-label { display: inline-flex; align-items: center; gap: 6px; flex: none; cursor: pointer; }
.dcs-check {
  width: 16px;
  height: 16px;
  margin: 0;
  flex: none;
  accent-color: var(--dsw-alias-brand-primary);
  cursor: pointer;
}
.dcs-list { flex: 1; min-height: 0; overflow-y: auto; overflow-x: hidden; margin: 0; padding: 0; list-style: none; overscroll-behavior: contain; }
.dcs-row {
  position: relative;
  display: flex;
  align-items: flex-start;
  gap: 6px;
  padding: 10px 10px 10px 8px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l1);
  min-width: 0;
}
.dcs-row:last-child { border-bottom: 0; }
.dcs-row[data-focused="true"] { background: color-mix(in srgb, var(--dsw-alias-brand-primary) 6%, transparent); }
.dcs-row[data-focused="true"]::before {
  content: "";
  position: absolute;
  left: 0;
  top: 8px;
  bottom: 8px;
  width: 2px;
  border-radius: 2px;
  background: var(--dsw-alias-brand-primary);
}
@media (hover: hover) {
  .dcs-row:hover { background: color-mix(in srgb, var(--dsw-alias-label-primary) 4%, transparent); }
  .dcs-row[data-focused="true"]:hover { background: color-mix(in srgb, var(--dsw-alias-brand-primary) 8%, transparent); }
}
.dcs-check-wrap { flex: none; display: inline-flex; align-items: center; justify-content: center; padding: 2px 4px; }
.dcs-row-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 0;
  border: 0;
  background: transparent;
  color: inherit;
  text-align: left;
}
.dcs-row-top { display: flex; align-items: center; gap: 6px; min-width: 0; }
.dcs-row-title {
  flex: 1;
  min-width: 0;
  font-size: 14px;
  line-height: 20px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dcs-row-preview {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
}
.dcs-row-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 2px 8px;
  min-width: 0;
  font-size: 11.5px;
  line-height: 16px;
  color: var(--dsw-alias-label-secondary);
}
.dcs-row-cwd { display: inline-flex; align-items: center; gap: 4px; flex: 1 1 110px; min-width: 0; overflow: hidden; }
.dcs-row-cwd-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.dcs-row-model { flex: 0 1 auto; max-width: 46%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dcs-row-time { flex: none; margin-left: auto; white-space: nowrap; }
.dcs-row-badges { display: inline-flex; align-items: center; gap: 4px; flex: none; }

/* Selection bar at the foot of the list */
.dcs-selectbar {
  flex: none;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px 8px;
  padding: 8px 12px;
  border-top: 0.5px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-1);
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}
.dcs-selectbar-info { display: flex; flex-direction: column; gap: 1px; min-width: 0; flex: 1 1 110px; }
.dcs-selectbar-count { color: var(--dsw-alias-label-primary); font-weight: 500; }
.dcs-selectbar-hint { font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-secondary); }
.dcs-selectbar-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }

/* Shared empty / loading states */
.dcs-empty {
  flex: 1;
  min-height: 160px;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 28px 20px;
  text-align: center;
  color: var(--dsw-alias-label-secondary);
  font-size: 13px;
  line-height: 20px;
}
.dcs-empty-icon { display: inline-flex; color: var(--dsw-alias-label-secondary); opacity: 0.75; margin-bottom: 2px; }
.dcs-empty-title { font-size: 14px; line-height: 20px; font-weight: 500; color: var(--dsw-alias-label-primary); overflow-wrap: anywhere; }
.dcs-empty-hint { max-width: 360px; overflow-wrap: anywhere; }
.dcs-empty-actions { display: flex; flex-wrap: wrap; justify-content: center; gap: 8px; margin-top: 6px; }
.dcs-loading { display: inline-flex; align-items: center; gap: 8px; }

/* Right pane: shared pane head */
.dcs-pane-head {
  flex: none;
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 12px 14px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-1);
}
.dcs-pane-titlewrap { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.dcs-pane-title { margin: 0; font-size: 16px; line-height: 24px; font-weight: 500; overflow-wrap: anywhere; }
.dcs-pane-subtitle { margin: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.dcs-back { display: none; }
.dcs-pane-scroll { flex: 1; min-height: 0; overflow-y: auto; overflow-x: hidden; padding: 14px; overscroll-behavior: contain; }

/* Focused thread */
.dcs-thread { flex: 1; min-height: 0; display: flex; flex-direction: column; }
.dcs-thread-head {
  flex: none;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 12px 14px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-1);
}
.dcs-thread-top { display: flex; align-items: flex-start; gap: 8px; min-width: 0; }
.dcs-thread-titlewrap { display: flex; flex: 1; flex-direction: column; gap: 3px; min-width: 0; }
.dcs-thread-title {
  margin: 0;
  font-size: 15px;
  line-height: 22px;
  font-weight: 500;
  overflow-wrap: anywhere;
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  overflow: hidden;
}
.dcs-thread-statusrow { display: flex; flex-wrap: wrap; align-items: center; gap: 5px; }
.dcs-thread-actions { display: flex; flex: none; align-items: center; gap: 6px; }
.dcs-thread-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 3px 10px;
  min-width: 0;
  font-size: 11.5px;
  line-height: 16px;
  color: var(--dsw-alias-label-secondary);
}
.dcs-meta-item { display: inline-flex; align-items: center; gap: 4px; min-width: 0; max-width: 100%; }
.dcs-meta-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.dcs-copy {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 22px;
  max-width: 100%;
  padding: 0 6px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font-size: 11px;
  line-height: 16px;
  min-width: 0;
}
.dcs-copy code { font-size: 11px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
@media (hover: hover) {
  .dcs-copy:hover { background: color-mix(in srgb, var(--dsw-alias-label-primary) 8%, transparent); color: var(--dsw-alias-label-primary); }
}
.dcs-returnbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px 8px;
  padding: 6px 8px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: var(--dcs-radius-sm);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 5%, transparent);
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}
.dcs-returnbar-text { flex: 1 1 140px; min-width: 0; overflow-wrap: anywhere; }

.dcs-thread-body { flex: 1; min-height: 0; display: flex; flex-direction: column; }
.dcs-transcript-wrap { position: relative; flex: 1; min-height: 0; display: flex; }
.dcs-transcript {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  padding: 14px;
  overscroll-behavior: contain;
}
.dcs-transcript-inner { width: 100%; max-width: 960px; margin: 0 auto; display: flex; flex-direction: column; gap: 18px; }
.dcs-jump {
  position: absolute;
  right: 14px;
  bottom: 10px;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 28px;
  padding: 0 10px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: 999px;
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  font-size: 12px;
  line-height: 18px;
  font-weight: 500;
}
@media (hover: hover) {
  .dcs-jump:hover { background: color-mix(in srgb, var(--dsw-alias-label-primary) 8%, var(--dsw-alias-bg-layer-1)); }
}

/* Transcript turns and items */
.dcs-turn { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
.dcs-turn + .dcs-turn { padding-top: 16px; border-top: 0.5px solid var(--dsw-alias-border-l1); }
.dcs-turn-head { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; min-width: 0; }
.dcs-turn-waiting { display: inline-flex; align-items: center; gap: 6px; }
.dcs-items { display: flex; flex-direction: column; gap: 12px; min-width: 0; }
.dcs-exchange { display: flex; flex-direction: column; gap: 8px; min-width: 0; }

.dcs-msg-user {
  align-self: flex-end;
  max-width: min(88%, 700px);
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 10px 14px 11px;
  border: 0.5px solid color-mix(in srgb, var(--dsw-alias-brand-primary) 38%, transparent);
  border-radius: 14px 14px 4px 14px;
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 10%, var(--dsw-alias-bg-layer-1));
  min-width: 0;
}
.dcs-msg-user .dcs-msg-label { color: var(--dsw-alias-brand-primary); font-weight: 600; }
.dcs-msg-user .dcs-msg-text { font-size: 14px; line-height: 1.6; }
.dcs-msg-agent {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 10px 12px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: var(--dcs-radius-lg);
  background: var(--dsw-alias-bg-base);
  min-width: 0;
}
.dcs-msg-agent[data-variant="answer"] {
  padding: 12px 14px 13px;
  border: 0.5px solid color-mix(in srgb, var(--dsw-alias-brand-primary) 28%, var(--dsw-alias-border-l2));
  border-left: 3px solid var(--dsw-alias-brand-primary);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 4%, var(--dsw-alias-bg-layer-1));
}
.dcs-msg-agent[data-variant="answer"] .dcs-msg-label { color: var(--dsw-alias-brand-primary); font-weight: 600; }
.dcs-msg-agent[data-variant="answer"] .dcs-msg-text { font-size: 14.5px; line-height: 1.68; }
.dcs-msg-agent[data-variant="process"] {
  gap: 2px;
  padding: 6px 10px;
  border: 0;
  border-left: 2px solid var(--dsw-alias-border-l2);
  border-radius: 8px;
  background: transparent;
}
.dcs-msg-agent[data-variant="process"] .dcs-msg-text { font-size: 13px; line-height: 1.55; color: var(--dsw-alias-label-secondary); }
.dcs-msg-label { display: flex; flex-wrap: wrap; align-items: center; gap: 5px; font-size: 11px; line-height: 16px; font-weight: 500; color: var(--dsw-alias-label-secondary); }
.dcs-msg-text {
  margin: 0;
  font-size: 14px;
  line-height: 1.62;
  color: var(--dsw-alias-label-primary);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  word-break: break-word;
  min-width: 0;
}
.dcs-typing { display: inline-flex; align-items: center; gap: 6px; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; }

/* Collapsible process group: reasoning, commands, tools, progress messages */
.dcs-process {
  min-width: 0;
  overflow: hidden;
  border: 0.5px solid var(--dsw-alias-border-l1);
  border-radius: 12px;
  background: color-mix(in srgb, var(--dsw-alias-label-primary) 3%, var(--dsw-alias-bg-base));
}
.dcs-process-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  width: 100%;
  padding: 8px 10px;
  text-align: left;
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
  line-height: 18px;
  background: transparent;
  cursor: pointer;
}
@media (hover: hover) {
  .dcs-process-head:hover { color: var(--dsw-alias-label-primary); background: color-mix(in srgb, var(--dsw-alias-label-primary) 4%, transparent); }
}
.dcs-process-chevron { display: inline-flex; flex: none; }
.dcs-process-title { font-weight: 600; color: var(--dsw-alias-label-primary); }
.dcs-process-count {
  display: inline-flex;
  align-items: center;
  height: 18px;
  padding: 0 6px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--dsw-alias-label-primary) 8%, transparent);
  color: var(--dsw-alias-label-secondary);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}
.dcs-process-pills { display: inline-flex; flex-wrap: wrap; gap: 4px; min-width: 0; }
.dcs-process-pill {
  display: inline-flex;
  align-items: center;
  height: 18px;
  padding: 0 6px;
  border: 0.5px solid var(--dsw-alias-border-l1);
  border-radius: 999px;
  color: var(--dsw-alias-label-secondary);
  font-size: 11px;
  white-space: nowrap;
}
.dcs-process-live { margin-left: auto; }
.dcs-process-body {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 6px 10px 10px;
  border-top: 0.5px solid var(--dsw-alias-border-l1);
  min-width: 0;
}
.dcs-process-body .dcs-card { background: var(--dsw-alias-bg-base); }

.dcs-transcript-notice {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding: 8px 10px;
  border: 0.5px solid var(--dsw-alias-border-l1);
  border-radius: 10px;
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
  line-height: 18px;
}
.dcs-transcript-notice-text { flex: 1 1 auto; min-width: 0; }

.dcs-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 10px;
  border: 0.5px solid var(--dsw-alias-border-l1);
  border-radius: var(--dcs-radius-lg);
  background: var(--dsw-alias-bg-base);
  min-width: 0;
}
.dcs-card-head { display: flex; flex-wrap: wrap; align-items: center; gap: 5px 6px; min-width: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.dcs-card-icon { display: inline-flex; flex: none; color: var(--dsw-alias-label-secondary); }
.dcs-card-title { font-weight: 500; color: var(--dsw-alias-label-primary); white-space: nowrap; }
.dcs-card-sub { display: flex; align-items: center; gap: 4px; min-width: 0; font-size: 11.5px; line-height: 16px; color: var(--dsw-alias-label-secondary); }
.dcs-card-sub-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.dcs-code-inline {
  display: inline-block;
  max-width: 100%;
  padding: 1px 6px;
  border-radius: 6px;
  background: color-mix(in srgb, var(--dsw-alias-label-primary) 6%, transparent);
  font-family: var(--dcs-mono);
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-primary);
  overflow-wrap: anywhere;
  word-break: break-word;
  min-width: 0;
}
.dcs-command-text {
  margin: 0;
  padding: 6px 8px;
  border-radius: var(--dcs-radius-sm);
  background: color-mix(in srgb, var(--dsw-alias-label-primary) 5%, transparent);
  font-family: var(--dcs-mono);
  font-size: 12px;
  line-height: 1.55;
  color: var(--dsw-alias-label-primary);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  word-break: break-word;
}
.dcs-output {
  margin: 0;
  padding: 8px 10px;
  border: 0.5px solid var(--dsw-alias-border-l1);
  border-radius: var(--dcs-radius-sm);
  background: var(--dsw-alias-bg-layer-2);
  font-family: var(--dcs-mono);
  font-size: 12px;
  line-height: 1.55;
  color: var(--dsw-alias-label-primary);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  word-break: break-word;
  max-height: 280px;
  overflow: auto;
}
.dcs-live-line { display: inline-flex; align-items: center; gap: 6px; }

.dcs-reasoning {
  border: 0.5px solid var(--dsw-alias-border-l1);
  border-radius: var(--dcs-radius-lg);
  background: var(--dsw-alias-bg-base);
  min-width: 0;
}
.dcs-reasoning-head {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 10px;
  list-style: none;
  cursor: pointer;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
  min-width: 0;
}
.dcs-reasoning-head::-webkit-details-marker { display: none; }
.dcs-reasoning-head::marker { content: ""; }
@media (hover: hover) {
  .dcs-reasoning-head:hover { color: var(--dsw-alias-label-primary); }
}
.dcs-reasoning-chevron { display: inline-flex; flex: none; transition: transform 0.15s; }
.dcs-reasoning[open] .dcs-reasoning-chevron { transform: rotate(90deg); }
.dcs-reasoning-label { flex: none; font-weight: 500; color: var(--dsw-alias-label-primary); }
.dcs-reasoning-preview { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dcs-reasoning-body { display: flex; flex-direction: column; gap: 8px; padding: 0 10px 10px; min-width: 0; }
.dcs-reasoning-section { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
.dcs-kv-label { font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-secondary); }
.dcs-reasoning-text {
  margin: 0;
  padding: 8px 10px;
  border: 0.5px solid var(--dsw-alias-border-l1);
  border-radius: var(--dcs-radius-sm);
  background: var(--dsw-alias-bg-layer-2);
  font-family: var(--dcs-mono);
  font-size: 12px;
  line-height: 1.55;
  color: var(--dsw-alias-label-primary);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  word-break: break-word;
  max-height: 280px;
  overflow: auto;
}

.dcs-details {
  border: 0.5px solid var(--dsw-alias-border-l1);
  border-radius: var(--dcs-radius-sm);
  background: var(--dsw-alias-bg-layer-2);
  min-width: 0;
}
.dcs-details-head {
  display: flex;
  align-items: center;
  gap: 5px;
  padding: 6px 8px;
  list-style: none;
  cursor: pointer;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}
.dcs-details-head::-webkit-details-marker { display: none; }
.dcs-details-head::marker { content: ""; }
.dcs-details-chevron { display: inline-flex; flex: none; transition: transform 0.15s; }
.dcs-details[open] > .dcs-details-head .dcs-details-chevron { transform: rotate(90deg); }
.dcs-details-body { display: flex; flex-direction: column; gap: 8px; padding: 0 8px 8px; min-width: 0; }
.dcs-details-section { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
.dcs-details-text {
  margin: 0;
  padding: 8px 10px;
  border: 0.5px solid var(--dsw-alias-border-l1);
  border-radius: var(--dcs-radius-sm);
  background: var(--dsw-alias-bg-base);
  font-family: var(--dcs-mono);
  font-size: 12px;
  line-height: 1.55;
  color: var(--dsw-alias-label-primary);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  word-break: break-word;
  max-height: 280px;
  overflow: auto;
}

.dcs-change-list { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.dcs-change { display: flex; align-items: flex-start; gap: 6px; min-width: 0; font-size: 12px; line-height: 18px; }
.dcs-change-path { font-family: var(--dcs-mono); font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-primary); overflow-wrap: anywhere; word-break: break-word; min-width: 0; }
.dcs-receivers { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; min-width: 0; }
.dcs-chip {
  display: inline-block;
  max-width: 100%;
  padding: 1px 6px;
  border-radius: 6px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  background: transparent;
  font-family: var(--dcs-mono);
  font-size: 11px;
  line-height: 16px;
  color: var(--dsw-alias-label-secondary);
  overflow-wrap: anywhere;
}
.dcs-compaction {
  align-self: center;
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  justify-content: center;
  gap: 5px 6px;
  max-width: 100%;
  padding: 5px 10px;
  border: 0.5px dashed var(--dsw-alias-border-l2);
  border-radius: 999px;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
  min-width: 0;
}
.dcs-compaction-label { font-weight: 500; color: var(--dsw-alias-label-primary); }
.dcs-compaction-summary { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 100%; }

/* Composer */
.dcs-composer {
  flex: none;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px 12px;
  border-top: 0.5px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-1);
}
.dcs-composer-box {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 10px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: var(--dcs-radius-lg);
  background: var(--dsw-alias-bg-base);
  transition: border-color 0.15s;
}
.dcs-composer-box:focus-within { border-color: var(--dsw-alias-brand-primary); }
.dcs-textarea {
  width: 100%;
  min-height: 64px;
  max-height: 220px;
  padding: 0;
  border: 0;
  outline: none;
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font-size: 14px;
  line-height: 1.55;
  resize: vertical;
  min-width: 0;
}
.dcs-textarea::placeholder,
.dcs-input::placeholder { color: var(--dsw-alias-label-secondary); opacity: 0.8; }
.dcs-composer-foot { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px 8px; }
.dcs-hint { font-size: 11.5px; line-height: 16px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.dcs-composer-actions { display: flex; align-items: center; gap: 6px; margin-left: auto; }

/* New-session form */
.dcs-form { display: flex; flex-direction: column; gap: 14px; max-width: 720px; margin: 0 auto; width: 100%; }
.dcs-field { display: flex; flex-direction: column; gap: 5px; min-width: 0; }
.dcs-label { font-size: 13px; line-height: 20px; font-weight: 500; color: var(--dsw-alias-label-primary); }
.dcs-input {
  width: 100%;
  height: 36px;
  padding: 0 10px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: var(--dcs-radius-md);
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
  font-size: 13px;
  min-width: 0;
}
.dcs-textarea-field {
  width: 100%;
  min-height: 120px;
  padding: 9px 10px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: var(--dcs-radius-md);
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
  font-size: 13px;
  line-height: 1.55;
  resize: vertical;
  min-width: 0;
}
.dcs-input:focus-visible,
.dcs-textarea-field:focus-visible {
  border-color: var(--dsw-alias-brand-primary);
  outline: 2px solid color-mix(in srgb, var(--dsw-alias-brand-primary) 30%, transparent);
  outline-offset: 1px;
}
.dcs-field-hint { font-size: 11.5px; line-height: 16px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.dcs-field-error { font-size: 12px; line-height: 18px; color: var(--dsw-alias-state-error-primary); overflow-wrap: anywhere; }
.dcs-form-actions { display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 8px; }
.dcs-form-error { display: flex; align-items: flex-start; gap: 8px; }

/* Parallel dispatch */
.dcs-dispatch-inner { display: flex; flex-direction: column; gap: 10px; max-width: 920px; margin: 0 auto; width: 100%; }
.dcs-section-title { margin: 0; font-size: 12px; line-height: 18px; font-weight: 500; color: var(--dsw-alias-label-secondary); }
.dcs-dispatch-list { display: flex; flex-direction: column; gap: 6px; margin: 0; padding: 0; list-style: none; }
.dcs-dispatch-row {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 10px;
  border: 0.5px solid var(--dsw-alias-border-l1);
  border-radius: var(--dcs-radius-lg);
  background: var(--dsw-alias-bg-base);
  min-width: 0;
}
.dcs-dispatch-main { display: flex; align-items: flex-start; gap: 6px; min-width: 0; }
.dcs-dispatch-info { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 3px; }
.dcs-dispatch-title { font-size: 13px; line-height: 20px; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.dcs-dispatch-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 2px 8px; min-width: 0; font-size: 11.5px; line-height: 16px; color: var(--dsw-alias-label-secondary); }
.dcs-dispatch-actions { display: flex; flex: none; align-items: center; gap: 4px; }
.dcs-dispatch-result { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 6px; min-width: 0; font-size: 12px; line-height: 18px; }
.dcs-result-error { color: var(--dsw-alias-state-error-primary); overflow-wrap: anywhere; min-width: 0; }
.dcs-inline-error { display: flex; align-items: flex-start; gap: 5px; min-width: 0; color: var(--dsw-alias-state-error-primary); font-size: 12px; line-height: 18px; overflow-wrap: anywhere; }
.dcs-result-ok { display: inline-flex; align-items: center; gap: 4px; color: var(--dsw-alias-state-success-primary); font-size: 12px; line-height: 18px; flex: none; }

/* Pending state inside the right pane */
.dcs-pane-loading { flex: 1; display: flex; align-items: center; justify-content: center; padding: 28px 20px; }

/* Narrow layouts: one pane at a time, 390px-friendly controls */
@media (max-width: 860px) {
  .dcs-body {
    grid-template-columns: minmax(0, 1fr);
    gap: 0;
    padding: 12px clamp(12px, 3vw, 16px) 16px;
  }
  .dcs-root[data-pane="list"] .dcs-rightpane { display: none; }
  .dcs-root[data-pane="thread"] .dcs-listpane { display: none; }
  .dcs-back { display: inline-flex; }
  .dcs-header { padding: 16px clamp(12px, 3vw, 16px) 12px; }
  .dcs-title { font-size: 19px; line-height: 26px; }
  .dcs-transcript { padding: 12px; }
  .dcs-jump { right: 10px; bottom: 8px; }
  .dcs-msg-user { max-width: 94%; border-radius: 12px 12px 4px 12px; }
}
@media (max-width: 520px) {
  .dcs-header-actions { width: 100%; justify-content: flex-start; }
  .dcs-header-actions .dcs-btn { flex: 0 1 auto; }
  .dcs-thread-top { flex-wrap: wrap; }
  .dcs-thread-actions { margin-left: auto; }
  .dcs-pane-head { flex-wrap: wrap; }
  .dcs-composer { padding: 8px 10px 10px; }
  .dcs-approval-actions .dcs-btn { flex: 1 1 auto; }
  .dcs-selectbar-actions { width: 100%; }
  .dcs-selectbar-actions .dcs-btn { flex: 1 1 auto; }
}
@media (pointer: coarse) {
  .dcs-input, .dcs-textarea-field, .dcs-textarea, .dcs-search input { font-size: 16px; }
}
`;

    const useState = React.useState;
    const useEffect = React.useEffect;
    const useRef = React.useRef;
    const useMemo = React.useMemo;
    const useCallback = React.useCallback;

    /* ----------------------------------------------------------------------
     * Small shared presentational pieces
     * -------------------------------------------------------------------- */
    function StatusDot(props) {
      return h('span', {
        className: 'dcs-dot',
        'data-tone': props.tone || 'idle',
        'data-pulse': props.pulse ? 'true' : undefined,
        'aria-hidden': true,
      });
    }

    function Pill(props) {
      return h('span', { className: 'dcs-pill', 'data-tone': props.tone || 'idle' },
        props.dot ? h(StatusDot, { tone: props.tone, pulse: props.pulse === true }) : null,
        props.label);
    }

    function Notice(props) {
      const tone = props.tone || 'info';
      const icon = tone === 'success'
        ? h(IconCheck, { size: 13 })
        : (tone === 'error' || tone === 'warn' ? h(IconWarning, { size: 13 }) : h(IconSparkle, { size: 13 }));
      const action = props.action;
      return h('div', { className: 'dcs-notice', 'data-tone': tone, role: tone === 'error' ? 'alert' : 'status' },
        h('span', { className: 'dcs-notice-icon' }, icon),
        h('span', { className: 'dcs-notice-body' },
          h('span', { className: 'dcs-notice-title' }, props.title || ''),
          props.detail ? h('span', { className: 'dcs-notice-detail' }, props.detail) : null),
        action
          ? h('span', { className: 'dcs-notice-action' },
            h('button', {
              type: 'button',
              className: 'dcs-btn',
              'data-size': 'sm',
              disabled: action.disabled === true,
              onClick: action.onClick,
            }, action.label))
          : null,
        props.onDismiss
          ? h('button', {
            type: 'button',
            className: 'dcs-notice-dismiss',
            'aria-label': props.dismissLabel || 'Dismiss',
            title: props.dismissLabel || 'Dismiss',
            onClick: props.onDismiss,
          }, h(IconClose, { size: 12 }))
          : null);
    }

    function EmptyState(props) {
      const actions = Array.isArray(props.actions) ? props.actions : [];
      return h('div', { className: 'dcs-empty' },
        h('span', { className: 'dcs-empty-icon' }, props.icon ? h(props.icon, { size: 24 }) : h(IconSparkle, { size: 24 })),
        h('div', { className: 'dcs-empty-title' }, props.title || ''),
        props.hint ? h('div', { className: 'dcs-empty-hint' }, props.hint) : null,
        actions.length > 0
          ? h('div', { className: 'dcs-empty-actions' }, actions.map((action, index) => h('button', {
            key: 'action-' + index,
            type: 'button',
            className: 'dcs-btn',
            'data-variant': action.variant || undefined,
            'data-size': 'sm',
            disabled: action.disabled === true,
            onClick: action.onClick,
          }, action.spinner ? h('span', { className: 'dcs-spinner' }) : null, action.label)))
          : null);
    }

    function LoadingState(props) {
      return h('div', { className: 'dcs-empty' },
        h('span', { className: 'dcs-loading' }, h('span', { className: 'dcs-spinner' }), props.label || ''));
    }

    /* ----------------------------------------------------------------------
     * Pending approvals. A user-only decision: the cards carry Allow once /
     * Allow for session / Deny and state that DSH agents cannot approve.
     * -------------------------------------------------------------------- */
    function ApprovalCard(props) {
      const { t, approval, threadLabel, busyDecision, error, onOpenThread, onDecide } = props;
      const hasRequestId = typeof approval.requestId === 'string' && approval.requestId !== '';
      const busy = typeof busyDecision === 'string' && busyDecision !== '';
      const kindLabel = approvalKindLabel(approval.kind, t);
      const title = shortText(approval.title, 240) || kindLabel;
      const detail = approval.detail ? clipForDisplay(approval.detail, t, 2000) : '';
      const paramsText = jsonDisplay(approval.params, t);
      const showMethod = approval.method !== '' && approval.method !== title;
      const decide = (decision) => {
        if (busy || !hasRequestId) return;
        onDecide(approval.requestId, decision);
      };
      return h('article', { className: 'dcs-approval' },
        h('div', { className: 'dcs-approval-head' },
          h('span', { className: 'dcs-approval-tag' },
            h(IconLock, { size: 11 }),
            kindLabel),
          h('span', { className: 'dcs-approval-title' }, title),
          approval.threadId !== ''
            ? h('button', {
              type: 'button',
              className: 'dcs-linkbtn',
              onClick: () => onOpenThread(approval.threadId),
              title: threadLabel,
            }, h(IconChevronRight, { size: 11 }), t('approvals.openThread'))
            : null),
        detail ? h('pre', { className: 'dcs-approval-detail' }, detail) : null,
        h('div', { className: 'dcs-approval-meta' },
          approval.threadId !== '' ? h('span', null, threadLabel) : null,
          showMethod ? h('span', null, t('approvals.method', { method: approval.method })) : null,
          hasRequestId ? h('code', { title: approval.requestId }, t('approvals.requestId', { id: shortText(approval.requestId, 48) })) : null),
        paramsText
          ? h('details', { className: 'dcs-details' },
            h('summary', { className: 'dcs-details-head' },
              h('span', { className: 'dcs-details-chevron', 'aria-hidden': true }, h(IconChevronRight, { size: 12 })),
              t('approvals.details')),
            h('div', { className: 'dcs-details-body' },
              h('pre', { className: 'dcs-details-text' }, paramsText)))
          : null,
        !hasRequestId
          ? h('div', { className: 'dcs-approval-meta' }, t('approvals.missingId'))
          : null,
        error
          ? h('div', { className: 'dcs-approval-error', role: 'alert' },
            h(IconWarning, { size: 13 }),
            h('span', null, t('approvals.failed') + ' · ' + error))
          : null,
        h('div', { className: 'dcs-approval-actions' },
          h('button', {
            type: 'button',
            className: 'dcs-btn',
            'data-variant': 'primary',
            'data-size': 'sm',
            disabled: busy || !hasRequestId,
            onClick: () => decide('accept'),
          }, busy && busyDecision === 'accept' ? h('span', { className: 'dcs-spinner' }) : h(IconCheck, { size: 13 }),
          busy && busyDecision === 'accept' ? t('approvals.submitting') : t('approvals.allowOnce')),
          h('button', {
            type: 'button',
            className: 'dcs-btn',
            'data-size': 'sm',
            disabled: busy || !hasRequestId,
            onClick: () => decide('acceptForSession'),
          }, busy && busyDecision === 'acceptForSession' ? h('span', { className: 'dcs-spinner' }) : null,
          busy && busyDecision === 'acceptForSession' ? t('approvals.submitting') : t('approvals.allowSession')),
          h('button', {
            type: 'button',
            className: 'dcs-btn',
            'data-variant': 'danger',
            'data-size': 'sm',
            disabled: busy || !hasRequestId,
            onClick: () => decide('decline'),
          }, busy && busyDecision === 'decline' ? h('span', { className: 'dcs-spinner' }) : h(IconClose, { size: 12 }),
          busy && busyDecision === 'decline' ? t('approvals.submitting') : t('approvals.deny'))));
    }

    function ApprovalTray(props) {
      const { t, approvals, sessionById, focusedThread, busyMap, errors, onOpenThread, onDecide } = props;
      if (!Array.isArray(approvals) || approvals.length === 0) return null;
      const labelFor = (threadId) => {
        if (!threadId) return '';
        const fromList = sessionById ? sessionById.get(threadId) : undefined;
        if (fromList) return sessionTitle(fromList, t);
        if (focusedThread && focusedThread.id === threadId) return sessionTitle(focusedThread, t);
        return t('approvals.threadFallback', { id: shortId(threadId) || '?' });
      };
      return h('section', { className: 'dcs-approvals', 'aria-label': t('approvals.aria') },
        h('div', { className: 'dcs-approvals-inner' },
          h('div', { className: 'dcs-approvals-head' },
            h('h2', { className: 'dcs-approvals-title' }, h(IconLock, { size: 13 }), t('approvals.title')),
            h('span', { className: 'dcs-approvals-count' }, t('approvals.count', { n: approvals.length })),
            h('span', { className: 'dcs-approvals-count' }, t('approvals.userOnly'))),
          approvals.map((approval, index) => {
            const key = approval.requestId || ('approval-' + index);
            const requestId = approval.requestId || '';
            return h(ApprovalCard, {
              key,
              t,
              approval,
              threadLabel: labelFor(approval.threadId),
              busyDecision: requestId ? (busyMap[requestId] || '') : '',
              error: requestId ? (errors[requestId] || '') : '',
              onOpenThread,
              onDecide,
            });
          })));
    }

    /* ----------------------------------------------------------------------
     * Session list
     * -------------------------------------------------------------------- */
    function SessionRow(props) {
      const { t, session, focused, selected, pendingApprovals, onToggleSelect, onFocus } = props;
      const title = sessionTitle(session, t);
      const preview = sessionPreview(session, t);
      const statusInfo = describeSession(session);
      const statusLabel = sessionStatusLabel(statusInfo.key, t);
      const cwdShort = shortCwd(session.cwd);
      const timeMs = session.updatedAtMs != null ? session.updatedAtMs : session.createdAtMs;
      const when = timeMs != null ? formatRelative(timeMs, t) : '';
      const timeTitle = timeMs != null
        ? (session.updatedAtMs != null
          ? t('time.updatedTitle', { time: formatAbsolute(timeMs) })
          : t('time.createdTitle', { time: formatAbsolute(timeMs) }))
        : '';
      return h('li', { className: 'dcs-row', 'data-focused': focused ? 'true' : undefined },
        h('span', { className: 'dcs-check-wrap' },
          h('input', {
            type: 'checkbox',
            className: 'dcs-check',
            checked: selected === true,
            'aria-label': t('list.selectSession', { title }),
            onChange: () => onToggleSelect(session.id),
          })),
        h('button', {
          type: 'button',
          className: 'dcs-row-main',
          onClick: () => onFocus(session.id),
          'aria-label': t('list.openSession', { title }),
          'aria-current': focused ? 'true' : undefined,
          title,
        },
        h('span', { className: 'dcs-row-top' },
          h('span', { className: 'dcs-row-title' }, title),
          h('span', { className: 'dcs-row-badges' },
            pendingApprovals > 0
              ? h(Pill, { tone: 'warn', label: t('list.pendingApprovals', { n: pendingApprovals }) })
              : null,
            h(Pill, { tone: statusInfo.tone, label: statusLabel, pulse: statusInfo.pulse, dot: true }))),
        preview ? h('span', { className: 'dcs-row-preview' }, preview) : null,
        h('span', { className: 'dcs-row-meta' },
          h('span', { className: 'dcs-row-cwd', title: session.cwd || t('list.noCwd') },
            h(IconFolder, { size: 11 }),
            h('span', { className: 'dcs-row-cwd-text' }, cwdShort || t('list.noCwd'))),
          session.model ? h('span', { className: 'dcs-row-model', title: session.model }, session.model) : null,
          when ? h('span', { className: 'dcs-row-time', title: timeTitle }, when) : null)));
    }

    function SessionListPane(props) {
      const {
        t, sessions, filtered, total, query, onQueryChange, selectedIds, onToggleSelect, onSelectAll,
        allFilteredSelected, focusedId, onFocus, approvalsByThread, stateLoading, stateError, stateLoaded,
        onRefresh, onOpenNew, selectedCount, onOpenDispatch, onClearSelection, refreshing,
      } = props;
      const trimmedQuery = query.trim();
      const countLabel = trimmedQuery !== ''
        ? t('list.countFiltered', { n: filtered.length, total })
        : t('list.count', { n: total });
      let body;
      if (stateError && !stateLoaded) {
        body = h(EmptyState, {
          icon: IconWarning,
          title: t('list.errorTitle'),
          hint: errorMessage(stateError, t) + ' · ' + t('list.errorHint'),
          actions: [{ label: t('error.retry'), onClick: onRefresh, spinner: refreshing === true }],
        });
      } else if (stateLoading && !stateLoaded) {
        body = h(LoadingState, { label: t('list.loading') });
      } else if (total === 0) {
        body = h(EmptyState, {
          icon: IconSparkle,
          title: t('list.emptyTitle'),
          hint: t('list.emptyHint'),
          actions: [
            { label: t('list.emptyAction'), variant: 'primary', onClick: onOpenNew },
            { label: t('header.refresh'), onClick: onRefresh, spinner: refreshing === true },
          ],
        });
      } else if (filtered.length === 0) {
        body = h(EmptyState, {
          icon: IconSearch,
          title: t('list.noMatchTitle'),
          hint: t('list.noMatchHint'),
          actions: [{ label: t('list.clearSearchAction'), onClick: () => onQueryChange('') }],
        });
      } else {
        body = h('ul', { className: 'dcs-list', 'aria-label': t('list.aria') },
          filtered.map((session) => h(SessionRow, {
            key: session.id,
            t,
            session,
            focused: session.id === focusedId,
            selected: selectedIds.has(session.id),
            pendingApprovals: approvalsByThread.get(session.id) || 0,
            onToggleSelect,
            onFocus,
          })));
      }
      const showStale = Boolean(stateError && stateLoaded);
      return h('div', { className: 'dcs-pane dcs-listpane' },
        h('div', { className: 'dcs-list-head' },
          h('span', { className: 'dcs-list-count' }, countLabel),
          h('label', { className: 'dcs-check-label', title: t('list.selectAll') },
            h('input', {
              type: 'checkbox',
              className: 'dcs-check',
              checked: allFilteredSelected === true,
              disabled: filtered.length === 0,
              'aria-label': t('list.selectAll'),
              onChange: () => onSelectAll(filtered),
            }))),
        showStale
          ? h('div', { className: 'dcs-pane-notice' },
            h(Notice, {
              t,
              tone: 'warn',
              title: t('notice.staleList'),
              detail: errorMessage(stateError, t),
              action: { label: t('error.retry'), onClick: onRefresh, disabled: refreshing === true },
              dismissLabel: t('error.dismiss'),
            }))
          : null,
        body,
        selectedCount > 0
          ? h('div', { className: 'dcs-selectbar' },
            h('div', { className: 'dcs-selectbar-info' },
              h('span', { className: 'dcs-selectbar-count' }, t('list.selectedCount', { n: selectedCount })),
              selectedCount === 1
                ? h('span', { className: 'dcs-selectbar-hint' }, t('list.selectedOneHint'))
                : null),
            h('div', { className: 'dcs-selectbar-actions' },
              selectedCount >= 2
                ? h('button', {
                  type: 'button',
                  className: 'dcs-btn',
                  'data-variant': 'primary',
                  'data-size': 'sm',
                  onClick: onOpenDispatch,
                }, h(IconAgents, { size: 13 }), t('list.dispatch'))
                : null,
              h('button', {
                type: 'button',
                className: 'dcs-btn',
                'data-variant': 'ghost',
                'data-size': 'sm',
                onClick: onClearSelection,
              }, t('list.clearSelection'))))
          : null);
    }

    /* ----------------------------------------------------------------------
     * Transcript items
     * -------------------------------------------------------------------- */
    function jsonDisplay(value, t) {
      const block = jsonBlock(value, MAX_JSON);
      if (block === '') return '';
      let full = '';
      try {
        full = toText(value);
      } catch (error) {
        full = block;
      }
      return full.length > MAX_JSON ? block + '\n' + t('notice.clipped') : block;
    }

    function DetailsBlock(props) {
      const sections = Array.isArray(props.sections) ? props.sections.filter((section) => section && section.text) : [];
      if (sections.length === 0) return null;
      return h('details', { className: 'dcs-details' },
        h('summary', { className: 'dcs-details-head' },
          h('span', { className: 'dcs-details-chevron', 'aria-hidden': true }, h(IconChevronRight, { size: 12 })),
          props.summary),
        h('div', { className: 'dcs-details-body' },
          sections.map((section, index) => h('div', { key: 'section-' + index, className: 'dcs-details-section' },
            section.label ? h('span', { className: 'dcs-kv-label' }, section.label) : null,
            h('pre', { className: 'dcs-details-text' }, section.text)))));
    }

    function ReasoningItem(props) {
      const { t, item } = props;
      const summaryText = clipForDisplay(item.summary, t, MAX_SUMMARY);
      const contentText = clipForDisplay(item.content, t, MAX_TEXT);
      const preview = shortText(item.summary, 140) || shortText(item.content, 140);
      const sections = [];
      if (summaryText) sections.push({ label: t('item.reasoningSummary'), text: summaryText });
      if (contentText) sections.push({ label: t('item.reasoningContent'), text: contentText });
      return h('details', { className: 'dcs-reasoning' },
        h('summary', { className: 'dcs-reasoning-head' },
          h('span', { className: 'dcs-reasoning-chevron', 'aria-hidden': true }, h(IconChevronRight, { size: 12 })),
          h('span', { className: 'dcs-reasoning-label' }, t('item.reasoning')),
          preview ? h('span', { className: 'dcs-reasoning-preview' }, preview) : null),
        h('div', { className: 'dcs-reasoning-body' },
          sections.length > 0
            ? sections.map((section, index) => h('div', { key: 'reasoning-' + index, className: 'dcs-reasoning-section' },
              h('span', { className: 'dcs-kv-label' }, section.label),
              h('pre', { className: 'dcs-reasoning-text' }, section.text)))
            : h('div', { className: 'dcs-muted' }, t('item.reasoningEmpty'))));
    }

    function CommandItem(props) {
      const { t, item } = props;
      const statusInfo = toolStatusInfo(item.status, t);
      const commandText = clipForDisplay(item.command, t, MAX_TEXT);
      const outputText = clipForDisplay(item.output, t, MAX_TEXT, item.live === true);
      const head = h('div', { className: 'dcs-card-head' },
        h('span', { className: 'dcs-card-icon' }, h(IconTerminal, { size: 13 })),
        h('span', { className: 'dcs-card-title' }, t('item.command')),
        statusInfo
          ? h(Pill, { tone: statusInfo.tone, label: statusInfo.label, pulse: statusInfo.pulse, dot: statusInfo.pulse })
          : null,
        item.exitCode !== '' ? h('code', { className: 'dcs-chip' }, t('item.exitCode', { code: item.exitCode })) : null,
        item.live
          ? h('span', { className: 'dcs-live' }, h(StatusDot, { tone: 'success', pulse: true }), t('item.live'))
          : null);
      const children = [head];
      if (item.cwd !== '') {
        children.push(h('div', { key: 'cwd', className: 'dcs-card-sub' },
          h(IconFolder, { size: 11 }),
          h('span', { className: 'dcs-card-sub-text', title: item.cwd }, t('item.commandCwd', { cwd: item.cwd }))));
      }
      if (commandText) children.push(h('pre', { key: 'command', className: 'dcs-command-text' }, commandText));
      if (outputText) {
        if (item.live) children.push(h('div', { key: 'live-label', className: 'dcs-kv-label' }, t('item.liveOutput')));
        children.push(h('pre', { key: 'output', className: 'dcs-output' }, outputText));
      } else if (item.live || (statusInfo && statusInfo.pulse === true)) {
        children.push(h('div', { key: 'waiting', className: 'dcs-muted dcs-live-line' },
          h(StatusDot, { tone: 'success', pulse: true }),
          t('item.waitingOutput')));
      } else {
        children.push(h('div', { key: 'none', className: 'dcs-muted' }, t('item.noOutput')));
      }
      return h('div', { className: 'dcs-card' }, children);
    }

    function FileChangeItem(props) {
      const { t, item } = props;
      const statusInfo = toolStatusInfo(item.status, t);
      const changes = Array.isArray(item.changes) ? item.changes : [];
      return h('div', { className: 'dcs-card' },
        h('div', { className: 'dcs-card-head' },
          h('span', { className: 'dcs-card-icon' }, h(IconFile, { size: 13 })),
          h('span', { className: 'dcs-card-title' }, t('item.fileChanges')),
          statusInfo
            ? h(Pill, { tone: statusInfo.tone, label: statusInfo.label, pulse: statusInfo.pulse, dot: statusInfo.pulse })
            : null),
        changes.length > 0
          ? h('ul', { className: 'dcs-change-list' },
            changes.map((change, index) => {
              const kindInfo = changeKindInfo(change.kind, t);
              return h('li', { key: 'change-' + index, className: 'dcs-change' },
                h(Pill, { tone: kindInfo.tone, label: kindInfo.label }),
                h('span', { className: 'dcs-change-path' }, shortText(change.path, 400) || t('item.noChanges')));
            }))
          : h('div', { className: 'dcs-muted' }, t('item.noChanges')));
    }

    function ToolCallItem(props) {
      const { t, item } = props;
      const statusInfo = toolStatusInfo(item.status, t);
      const isMcp = item.type === 'mcpToolCall';
      const target = isMcp
        ? [item.server, item.tool].filter((part) => part !== '').join(' / ')
        : item.tool;
      const argsText = jsonDisplay(item.arguments, t);
      const resultText = isMcp ? jsonDisplay(item.result, t) : jsonDisplay(item.output, t);
      return h('div', { className: 'dcs-card' },
        h('div', { className: 'dcs-card-head' },
          h('span', { className: 'dcs-card-icon' }, h(IconTool, { size: 13 })),
          h('span', { className: 'dcs-card-title' }, isMcp ? t('item.mcpTool') : t('item.toolCall')),
          target !== '' ? h('code', { className: 'dcs-code-inline' }, shortText(target, 120)) : null,
          statusInfo
            ? h(Pill, { tone: statusInfo.tone, label: statusInfo.label, pulse: statusInfo.pulse, dot: statusInfo.pulse })
            : null),
        h(DetailsBlock, {
          summary: t('item.details'),
          sections: [
            { label: t('item.arguments'), text: argsText },
            { label: isMcp ? t('item.result') : t('item.result'), text: resultText },
          ],
        }));
    }

    function WebSearchItem(props) {
      const { t, item } = props;
      const query = clipForDisplay(item.query, t, MAX_SUMMARY);
      if (!query) return null;
      return h('div', { className: 'dcs-card' },
        h('div', { className: 'dcs-card-head' },
          h('span', { className: 'dcs-card-icon' }, h(IconWeb, { size: 13 })),
          h('span', { className: 'dcs-card-title' }, t('item.webSearch'))),
        h('div', { className: 'dcs-msg-text' }, query));
    }

    function PlanItem(props) {
      const { t, item } = props;
      const text = clipForDisplay(item.text, t, MAX_TEXT, item.live === true);
      if (!text) return null;
      return h('div', { className: 'dcs-card' },
        h('div', { className: 'dcs-card-head' },
          h('span', { className: 'dcs-card-icon' }, h(IconPlan, { size: 13 })),
          h('span', { className: 'dcs-card-title' }, t('item.plan'))),
        h('div', { className: 'dcs-msg-text' }, text));
    }

    function CollabItem(props) {
      const { t, item } = props;
      const statusInfo = toolStatusInfo(item.status, t);
      const receivers = Array.isArray(item.receiverThreadIds) ? item.receiverThreadIds : [];
      const statesText = jsonDisplay(item.agentsStates, t);
      return h('div', { className: 'dcs-card' },
        h('div', { className: 'dcs-card-head' },
          h('span', { className: 'dcs-card-icon' }, h(IconAgents, { size: 13 })),
          h('span', { className: 'dcs-card-title' }, t('item.collab')),
          item.tool !== '' ? h('code', { className: 'dcs-code-inline' }, shortText(item.tool, 80)) : null,
          statusInfo
            ? h(Pill, { tone: statusInfo.tone, label: statusInfo.label, pulse: statusInfo.pulse, dot: statusInfo.pulse })
            : null),
        receivers.length > 0
          ? h('div', { className: 'dcs-receivers' },
            h('span', { className: 'dcs-kv-label' }, t('item.receivers')),
            receivers.map((id, index) => h('span', { key: 'receiver-' + index, className: 'dcs-chip', title: id }, shortId(id) || '?')))
          : null,
        h(DetailsBlock, { summary: t('item.detailsAgents'), sections: [{ label: '', text: statesText }] }));
    }

    function CompactionItem(props) {
      const { t, item } = props;
      const summary = shortText(item.summary, 140);
      return h('div', { className: 'dcs-compaction' },
        h(IconCompress, { size: 13 }),
        h('span', { className: 'dcs-compaction-label' }, t('item.compaction')),
        summary ? h('span', { className: 'dcs-compaction-summary' }, summary) : null);
    }

    function OtherItem(props) {
      const { t, item } = props;
      const label = shortText(item.label, 80) || t('item.other');
      const summary = clipForDisplay(item.summary, t, MAX_SUMMARY);
      return h('div', { className: 'dcs-card' },
        h('div', { className: 'dcs-card-head' },
          h('span', { className: 'dcs-card-icon' }, h(IconSparkle, { size: 13 })),
          h('span', { className: 'dcs-card-title' }, label)),
        summary ? h('div', { className: 'dcs-msg-text' }, summary) : null);
    }

    function UserMessageItem(props) {
      const { t, item } = props;
      const text = clipForDisplay(item.text, t, MAX_TEXT);
      if (!text) return null;
      return h('div', { className: 'dcs-msg-user' },
        h('div', { className: 'dcs-msg-label' }, t('item.you')),
        h('div', { className: 'dcs-msg-text' }, text));
    }

    function AgentMessageItem(props) {
      const { t, item, variant } = props;
      const isProgress = variant === 'process';
      const text = clipForDisplay(item.text, t, MAX_TEXT);
      const phase = phaseLabel(item.phase, t);
      const phaseKey = typeof item.phase === 'string' ? item.phase.replace(/[^a-zA-Z]/g, '').toLowerCase() : '';
      const isFinalPhase = phaseKey === 'final' || phaseKey === 'finalanswer';
      const labelText = isProgress
        ? t('item.agentProgress')
        : (isFinalPhase ? t('item.phaseFinal') : t('item.answer'));
      if (!text && !item.live) return null;
      const label = h('div', { className: 'dcs-msg-label' },
        isProgress ? null : h('span', { className: 'dcs-icon', 'aria-hidden': true }, h(IconSparkle, { size: 12 })),
        h('span', null, labelText),
        phase && isProgress ? h(Pill, { tone: 'idle', label: phase }) : null,
        item.live
          ? h('span', { className: 'dcs-live' }, h(StatusDot, { tone: 'success', pulse: true }), t('item.live'))
          : null);
      const className = 'dcs-msg-agent' + (isProgress ? ' dcs-msg-progress' : ' dcs-msg-answer');
      if (!text) {
        return h('div', { className, 'data-variant': isProgress ? 'process' : 'answer' },
          label,
          h('span', { className: 'dcs-typing' }, h(StatusDot, { tone: 'success', pulse: true }), t('item.typing')));
      }
      return h('div', { className, 'data-variant': isProgress ? 'process' : 'answer' },
        label,
        h('div', { className: 'dcs-msg-text' }, text));
    }

    function processCounts(items) {
      const counts = { reasoning: 0, commands: 0, files: 0, tools: 0, progress: 0, other: 0 };
      for (const item of items) {
        switch (item && item.type) {
          case 'reasoning': counts.reasoning += 1; break;
          case 'commandExecution': counts.commands += 1; break;
          case 'fileChange': counts.files += 1; break;
          case 'mcpToolCall':
          case 'dynamicToolCall':
          case 'webSearch':
          case 'collabAgentToolCall': counts.tools += 1; break;
          case 'agentMessage': counts.progress += 1; break;
          default: counts.other += 1; break;
        }
      }
      return counts;
    }

    /**
     * One collapsible "process" group: reasoning, commands, tool calls, file
     * changes, and intermediate Codex messages. Answers live outside the group.
     * While no answer exists yet (a turn is executing), the group opens so the
     * live work is visible; once an answer exists it auto-collapses unless the
     * user explicitly expanded it.
     */
    function ProcessGroup(props) {
      const { t, items, hasAnswer, live } = props;
      const [open, setOpen] = useState(() => hasAnswer !== true);
      const touchedRef = useRef(false);
      useEffect(() => {
        if (!touchedRef.current) setOpen(hasAnswer !== true);
      }, [hasAnswer, items.length]);
      if (!Array.isArray(items) || items.length === 0) return null;
      const counts = processCounts(items);
      const pills = [];
      if (counts.reasoning) pills.push(t('process.count.reasoning') + ' ' + counts.reasoning);
      if (counts.commands) pills.push(t('process.count.commands') + ' ' + counts.commands);
      if (counts.files) pills.push(t('process.count.files') + ' ' + counts.files);
      if (counts.tools) pills.push(t('process.count.tools') + ' ' + counts.tools);
      if (counts.progress) pills.push(t('process.count.progress') + ' ' + counts.progress);
      if (counts.other) pills.push(t('process.count.other') + ' ' + counts.other);
      const running = live === true && hasAnswer !== true;
      return h('div', { className: 'dcs-process', 'data-open': open ? 'true' : 'false' },
        h('button', {
          type: 'button',
          className: 'dcs-process-head',
          'aria-expanded': open,
          title: open ? t('process.collapse') : t('process.expand'),
          onClick: () => {
            touchedRef.current = true;
            setOpen((value) => !value);
          },
        },
          h('span', { className: 'dcs-process-chevron', 'aria-hidden': true },
            open ? h(IconChevronDown, { size: 14 }) : h(IconChevronRight, { size: 14 })),
          h('span', { className: 'dcs-process-title' }, t('process.title')),
          h('span', { className: 'dcs-process-count' }, String(items.length)),
          pills.length > 0
            ? h('span', { className: 'dcs-process-pills' },
                pills.map((label, index) => h('span', { key: 'pill-' + index, className: 'dcs-process-pill' }, label)))
            : null,
          running
            ? h('span', { className: 'dcs-live dcs-process-live' },
                h(StatusDot, { tone: 'success', pulse: true }), t('process.running'))
            : null),
        open
          ? h('div', { className: 'dcs-process-body' },
              items.map((item, index) => h(TranscriptItem, {
                key: (item && item.id ? item.id : 'process') + '-' + index,
                t,
                item,
                variant: 'process',
              })))
          : null);
    }

    function TranscriptItem(props) {
      const { t, item, variant } = props;
      if (!item || typeof item !== 'object') return null;
      switch (item.type) {
        case 'userMessage': return h(UserMessageItem, { t, item });
        case 'agentMessage': return h(AgentMessageItem, { t, item, variant });
        case 'reasoning': return h(ReasoningItem, { t, item });
        case 'commandExecution': return h(CommandItem, { t, item });
        case 'fileChange': return h(FileChangeItem, { t, item });
        case 'mcpToolCall':
        case 'dynamicToolCall': return h(ToolCallItem, { t, item });
        case 'webSearch': return h(WebSearchItem, { t, item });
        case 'plan': return h(PlanItem, { t, item });
        case 'collabAgentToolCall': return h(CollabItem, { t, item });
        case 'contextCompaction': return h(CompactionItem, { t, item });
        default: return h(OtherItem, { t, item });
      }
    }

    function buildExchanges(items) {
      const exchanges = [];
      let current = null;
      for (const item of items) {
        if (item && item.type === 'userMessage') {
          if (current) exchanges.push(current);
          current = { user: item, rest: [] };
        } else {
          if (!current) current = { user: null, rest: [] };
          current.rest.push(item);
        }
      }
      if (current) exchanges.push(current);
      return exchanges;
    }

    function TurnBlock(props) {
      const { t, turn } = props;
      const items = Array.isArray(turn.items) ? turn.items : [];
      const statusInfo = turnStatusInfo(turn.status, t);
      const errorText = turn.error ? clipForDisplay(turn.error, t, 2000) : '';
      if (items.length === 0 && !errorText && !statusInfo) return null;
      const children = [];
      if (statusInfo) {
        children.push(h('div', { key: 'head', className: 'dcs-turn-head' },
          h(Pill, { tone: statusInfo.tone, label: statusInfo.label, pulse: statusInfo.pulse, dot: statusInfo.pulse })));
      }
      if (errorText) {
        children.push(h('div', { key: 'error', className: 'dcs-notice', 'data-tone': 'error', role: 'alert' },
          h('span', { className: 'dcs-notice-icon' }, h(IconWarning, { size: 13 })),
          h('span', { className: 'dcs-notice-body' },
            h('span', { className: 'dcs-notice-title' }, t('turn.errorTitle')),
            h('span', { className: 'dcs-notice-detail' }, errorText))));
      }
      if (items.length > 0) {
        const exchanges = buildExchanges(items);
        const live = turn.status === 'inProgress';
        children.push(h('div', { key: 'items', className: 'dcs-items' },
          exchanges.map((exchange, index) => {
            let processItems = exchange.rest.slice();
            let answer = null;
            const lastRest = processItems[processItems.length - 1];
            if (lastRest && lastRest.type === 'agentMessage') {
              answer = lastRest;
              processItems = processItems.slice(0, -1);
            }
            const isLast = index === exchanges.length - 1;
            return h('div', { key: 'exchange-' + index, className: 'dcs-exchange' },
              exchange.user ? h(UserMessageItem, { key: 'user', t, item: exchange.user }) : null,
              processItems.length > 0
                ? h(ProcessGroup, { key: 'process', t, items: processItems, hasAnswer: Boolean(answer), live })
                : null,
              answer ? h(AgentMessageItem, { key: 'answer', t, item: answer, variant: 'answer' }) : null,
              live && isLast && !answer && processItems.length === 0
                ? h('div', { key: 'waiting', className: 'dcs-muted dcs-turn-waiting' },
                    h(StatusDot, { tone: 'success', pulse: true }),
                    exchange.user ? t('process.waiting') : t('turn.waiting'))
                : null);
          })));
      } else if (turn.status === 'inProgress') {
        children.push(h('div', { key: 'waiting', className: 'dcs-muted dcs-turn-waiting' },
          h(StatusDot, { tone: 'success', pulse: true }),
          t('turn.waiting')));
      }
      return h('section', { className: 'dcs-turn' }, children);
    }

    /* ----------------------------------------------------------------------
     * Composer (shared by the focused transcript and parallel dispatch)
     * -------------------------------------------------------------------- */
    function Composer(props) {
      const { t, value, onChange, onSend, busy, sendLabel, busyLabel, placeholder, hint, ariaLabel, disabled } = props;
      const handleKeyDown = (event) => {
        if (event.key !== 'Enter') return;
        const native = event.nativeEvent || {};
        // Never send while an IME is composing a candidate (e.g. Chinese input).
        if (event.isComposing === true || native.isComposing === true || event.keyCode === 229) return;
        // Shift/Alt+Enter inserts a newline; plain Enter and Ctrl/Cmd+Enter send.
        if (event.shiftKey || event.altKey) return;
        event.preventDefault();
        if (busy || disabled) return;
        onSend();
      };
      return h('div', { className: 'dcs-composer' },
        h('div', { className: 'dcs-composer-box' },
          h('textarea', {
            className: 'dcs-textarea',
            rows: 3,
            value: typeof value === 'string' ? value : '',
            placeholder,
            'aria-label': ariaLabel || t('composer.aria'),
            spellCheck: false,
            onChange: (event) => onChange(event.target.value),
            onKeyDown: handleKeyDown,
          }),
          h('div', { className: 'dcs-composer-foot' },
            h('span', { className: 'dcs-hint' }, hint),
            h('div', { className: 'dcs-composer-actions' },
              h('button', {
                type: 'button',
                className: 'dcs-btn',
                'data-variant': 'primary',
                'data-size': 'sm',
                disabled: busy === true || disabled === true,
                onClick: onSend,
              },
              busy ? h('span', { className: 'dcs-spinner' }) : h(IconSend, { size: 13 }),
              busy ? busyLabel : sendLabel)))));
    }

    /* ----------------------------------------------------------------------
     * Focused thread pane: transcript + composer
     * -------------------------------------------------------------------- */
    function ThreadPane(props) {
      const {
        t, focusedId, summary, threadData, threadError, loading, stateLoaded, stateError, bootLoading, refreshing,
        pendingApprovalCount, selectedCount, draft, sending, interrupting, notice,
        fullThread, onLoadFull,
        onDraftChange, onSend, onInterrupt, onDismissNotice, onBackToList, onRetry, onOpenDispatch,
        onOpenNew, onPickOther, canPickOther, copied, onCopyId,
      } = props;
      const scrollRef = useRef(null);
      const stickRef = useRef(true);
      const atBottomRef = useRef(true);
      const [atBottom, setAtBottom] = useState(true);

      useEffect(() => {
        stickRef.current = true;
        atBottomRef.current = true;
        setAtBottom(true);
      }, [focusedId]);

      useEffect(() => {
        const node = scrollRef.current;
        if (!node || !stickRef.current) return;
        try {
          node.scrollTop = node.scrollHeight;
        } catch (error) {
          /* layout may be unavailable */
        }
      }, [threadData]);

      const handleScroll = () => {
        const node = scrollRef.current;
        if (!node) return;
        const distance = node.scrollHeight - node.scrollTop - node.clientHeight;
        const near = distance < 72;
        stickRef.current = near;
        if (near !== atBottomRef.current) {
          atBottomRef.current = near;
          setAtBottom(near);
        }
      };

      const jumpToLatest = () => {
        const node = scrollRef.current;
        stickRef.current = true;
        atBottomRef.current = true;
        setAtBottom(true);
        if (node) {
          try {
            node.scrollTop = node.scrollHeight;
          } catch (error) {
            /* ignore */
          }
        }
      };

      if (!focusedId) {
        const staleError = stateError && !stateLoaded;
        if (staleError) {
          return h('div', { className: 'dcs-pane dcs-rightpane' },
            h(EmptyState, {
              icon: IconWarning,
              title: t('thread.errorTitle'),
              hint: errorMessage(stateError, t),
              actions: [
                { label: t('error.retry'), onClick: onRetry, spinner: refreshing === true },
                { label: t('header.newSession'), variant: 'primary', onClick: onOpenNew },
              ],
            }));
        }
        if (bootLoading) {
          return h('div', { className: 'dcs-pane dcs-rightpane' },
            h(LoadingState, { label: t('thread.bootLoading') }));
        }
        return h('div', { className: 'dcs-pane dcs-rightpane' },
          h(EmptyState, {
            icon: IconSparkle,
            title: t('thread.emptyTitle'),
            hint: t('thread.emptyHint'),
            actions: [{ label: t('list.emptyAction'), variant: 'primary', onClick: onOpenNew }],
          }));
      }

      const title = summary ? sessionTitle(summary, t) : t('list.unknownTitle');
      const statusInfo = summary ? describeSession(summary) : null;
      const running = Boolean(summary && (summary.running === true || summary.state === 'running'));
      const cwd = summary ? asString(summary.cwd) : '';
      const model = summary ? asString(summary.model) : '';
      const updatedMs = summary ? summary.updatedAtMs : null;
      const hasData = Boolean(threadData);
      const staleNotice = Boolean(threadError && hasData);
      const showInitialError = Boolean(threadError && !hasData && !loading);
      const turns = hasData && Array.isArray(threadData.turns) ? threadData.turns : [];
      const hasOmitted = Boolean(hasData && (threadData.truncated || turns.some((turn) => Number(turn.omittedItems) > 0)));
      const sendName = shortText(title, 32);
      const composerHint = running ? t('composer.hintRunning') : t('composer.hint');
      const errorInfo = threadError ? describeError(threadError, t) : null;
      const notFound = Boolean(errorInfo && (threadError.code === 'not_found' || threadError.status === 404));

      return h('div', { className: 'dcs-pane dcs-rightpane' },
        h('div', { className: 'dcs-thread' },
          h('div', { className: 'dcs-thread-head' },
            h('div', { className: 'dcs-thread-top' },
              h('button', {
                type: 'button',
                className: 'dcs-btn dcs-back',
                'data-variant': 'ghost',
                'data-size': 'sm',
                onClick: onBackToList,
              }, h(IconChevronLeft, { size: 13 }), t('thread.backToList')),
              h('div', { className: 'dcs-thread-titlewrap' },
                h('h2', { className: 'dcs-thread-title' }, title),
                h('div', { className: 'dcs-thread-statusrow' },
                  statusInfo
                    ? h(Pill, {
                      tone: statusInfo.tone,
                      label: sessionStatusLabel(statusInfo.key, t),
                      pulse: statusInfo.pulse,
                      dot: true,
                    })
                    : null,
                  pendingApprovalCount > 0
                    ? h(Pill, { tone: 'warn', label: t('list.pendingApprovals', { n: pendingApprovalCount }) })
                    : null)),
              h('div', { className: 'dcs-thread-actions' },
                running
                  ? h('button', {
                    type: 'button',
                    className: 'dcs-btn',
                    'data-variant': 'danger',
                    'data-size': 'sm',
                    disabled: interrupting === true,
                    onClick: onInterrupt,
                  }, interrupting ? h('span', { className: 'dcs-spinner' }) : h(IconStop, { size: 13 }),
                  interrupting ? t('thread.interrupting') : t('thread.interrupt'))
                  : null)),
            h('div', { className: 'dcs-thread-meta' },
              cwd
                ? h('span', { className: 'dcs-meta-item', title: cwd },
                  h(IconFolder, { size: 12 }),
                  h('span', { className: 'dcs-meta-text' }, cwd))
                : h('span', { className: 'dcs-meta-item' }, h(IconFolder, { size: 12 }), h('span', { className: 'dcs-meta-text' }, t('list.noCwd'))),
              model
                ? h('span', { className: 'dcs-meta-item', title: model },
                  h(IconSparkle, { size: 12 }),
                  h('span', { className: 'dcs-meta-text' }, model))
                : null,
              updatedMs != null
                ? h('span', { className: 'dcs-meta-item', title: t('time.updatedTitle', { time: formatAbsolute(updatedMs) }) },
                  h(IconClock, { size: 12 }),
                  h('span', { className: 'dcs-meta-text' }, formatRelative(updatedMs, t)))
                : null,
              h('button', {
                type: 'button',
                className: 'dcs-copy',
                onClick: onCopyId,
                title: t('thread.copyId') + ' · ' + focusedId,
                'aria-label': t('thread.copyId') + ': ' + focusedId,
              }, h(IconCopy, { size: 11 }),
              h('code', null, copied === 'id' ? t('thread.copied') : shortId(focusedId)))),
            selectedCount >= 2
              ? h('div', { className: 'dcs-returnbar' },
                h('span', { className: 'dcs-returnbar-text' }, t('thread.selectedHint', { n: selectedCount })),
                h('button', {
                  type: 'button',
                  className: 'dcs-btn',
                  'data-size': 'sm',
                  onClick: onOpenDispatch,
                }, h(IconAgents, { size: 13 }), t('thread.returnDispatch')))
              : null),
          h('div', { className: 'dcs-thread-body' },
            staleNotice
              ? h('div', { className: 'dcs-pane-notice' },
                h(Notice, {
                  t,
                  tone: 'warn',
                  title: t('notice.staleThread'),
                  detail: errorMessage(threadError, t),
                  action: { label: t('error.retry'), onClick: onRetry },
                  dismissLabel: t('error.dismiss'),
                }))
              : null,
            loading && !hasData
              ? h('div', { className: 'dcs-pane-loading' }, h(LoadingState, { label: t('thread.loading') }))
              : (showInitialError
                ? h(EmptyState, {
                  icon: IconWarning,
                  title: t('thread.errorTitle'),
                  hint: notFound
                    ? t('thread.notFoundHint') + ' · ' + errorMessage(threadError, t)
                    : errorMessage(threadError, t),
                  actions: [
                    { label: t('error.retry'), onClick: onRetry },
                    ...(canPickOther ? [{ label: t('thread.pickOther'), onClick: onPickOther }] : []),
                  ],
                })
                : h('div', { className: 'dcs-transcript-wrap' },
                  h('div', {
                    className: 'dcs-transcript',
                    ref: scrollRef,
                    onScroll: handleScroll,
                    role: 'log',
                    'aria-label': t('thread.transcriptAria'),
                    tabIndex: 0,
                  },
                  h('div', { className: 'dcs-transcript-inner' },
                    hasOmitted
                      ? h('div', { className: 'dcs-transcript-notice', role: 'status' },
                        fullThread
                          ? h('span', { className: 'dcs-transcript-notice-text' }, t('notice.fullCapped'))
                          : h('span', { className: 'dcs-transcript-notice-text' }, t('notice.truncated')),
                        fullThread
                          ? null
                          : h('button', {
                              type: 'button',
                              className: 'dcs-btn',
                              'data-size': 'sm',
                              onClick: onLoadFull,
                            }, t('notice.fullLoad')))
                      : null,
                    turns.length === 0
                      ? h('div', { className: 'dcs-empty' },
                        h('div', { className: 'dcs-empty-title' }, t('thread.noTurns')))
                      : turns.map((turn, index) => h(TurnBlock, { key: (turn.id || 'turn') + '-' + index, t, turn })))),
                  !atBottom
                    ? h('button', {
                      type: 'button',
                      className: 'dcs-jump',
                      onClick: jumpToLatest,
                    }, h(IconChevronDown, { size: 13 }), t('thread.jumpLatest'))
                    : null)),
            notice
              ? h('div', { className: 'dcs-pane-notice' },
                h(Notice, {
                  t,
                  tone: notice.tone || 'info',
                  title: notice.title || '',
                  detail: notice.detail || '',
                  onDismiss: onDismissNotice,
                  dismissLabel: t('error.dismiss'),
                }))
              : null,
            h(Composer, {
              t,
              value: draft,
              onChange: onDraftChange,
              onSend,
              busy: sending === true,
              sendLabel: t('composer.send'),
              busyLabel: t('composer.sending'),
              placeholder: sendName !== '' ? t('composer.placeholder', { name: sendName }) : t('composer.placeholderGeneric'),
              hint: composerHint,
              ariaLabel: t('composer.aria'),
            }))));
    }

    /* ----------------------------------------------------------------------
     * New-session inline panel
     * -------------------------------------------------------------------- */
    function NewSessionPane(props) {
      const {
        t, cwdOptions, defaultCwd, form, busy, error, onChangeCwd, onChangeText, onSubmit, onCancel,
        onBackToList,
      } = props;
      const cwdRef = useRef(null);
      const messageRef = useRef(null);
      useEffect(() => {
        const target = form.cwd ? messageRef.current : cwdRef.current;
        if (target && typeof target.focus === 'function') {
          try {
            target.focus();
          } catch (error) {
            /* ignore */
          }
        }
      }, []);
      const handleCwdKeyDown = (event) => {
        if (event.key !== 'Enter' || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return;
        const native = event.nativeEvent || {};
        if (event.isComposing === true || native.isComposing === true || event.keyCode === 229) return;
        event.preventDefault();
        if (messageRef.current && typeof messageRef.current.focus === 'function') {
          try {
            messageRef.current.focus();
          } catch (error) {
            /* ignore */
          }
        }
      };
      const handleMessageKeyDown = (event) => {
        if (event.key !== 'Enter') return;
        const native = event.nativeEvent || {};
        if (event.isComposing === true || native.isComposing === true || event.keyCode === 229) return;
        // Shift/Alt+Enter inserts a newline; plain Enter and Ctrl/Cmd+Enter start.
        if (event.shiftKey || event.altKey) return;
        event.preventDefault();
        if (!busy) onSubmit();
      };
      const handleSubmit = (event) => {
        event.preventDefault();
        if (!busy) onSubmit();
      };
      return h('div', { className: 'dcs-pane dcs-rightpane' },
        h('div', { className: 'dcs-thread' },
          h('div', { className: 'dcs-pane-head' },
            h('button', {
              type: 'button',
              className: 'dcs-btn dcs-back',
              'data-variant': 'ghost',
              'data-size': 'sm',
              onClick: onBackToList,
            }, h(IconChevronLeft, { size: 13 }), t('thread.backToList')),
            h('div', { className: 'dcs-pane-titlewrap' },
              h('h2', { className: 'dcs-pane-title' }, t('new.title')),
              h('p', { className: 'dcs-pane-subtitle' }, t('new.subtitle'))),
            h('button', {
              type: 'button',
              className: 'dcs-btn',
              'data-variant': 'ghost',
              'data-size': 'icon-sm',
              'aria-label': t('new.close'),
              title: t('new.close'),
              disabled: busy === true,
              onClick: onCancel,
            }, h(IconClose, { size: 14 }))),
          h('div', { className: 'dcs-pane-scroll' },
            h('form', { className: 'dcs-form', onSubmit: handleSubmit, noValidate: true },
              h('div', { className: 'dcs-field' },
                h('label', { className: 'dcs-label', htmlFor: 'dcs-new-cwd' }, t('new.cwd')),
                h('input', {
                  id: 'dcs-new-cwd',
                  className: 'dcs-input',
                  type: 'text',
                  ref: cwdRef,
                  value: form.cwd,
                  list: CWD_LIST_ID,
                  placeholder: t('new.cwdPlaceholder'),
                  autoComplete: 'off',
                  spellCheck: false,
                  disabled: busy === true,
                  'aria-invalid': form.cwdError ? 'true' : undefined,
                  onChange: (event) => onChangeCwd(event.target.value),
                  onKeyDown: handleCwdKeyDown,
                }),
                h('datalist', { id: CWD_LIST_ID },
                  cwdOptions.map((cwd, index) => h('option', { key: 'cwd-' + index, value: cwd }))),
                defaultCwd
                  ? h('span', { className: 'dcs-field-hint', title: defaultCwd }, t('new.cwdHint', { cwd: defaultCwd }))
                  : null,
                form.cwdError ? h('span', { className: 'dcs-field-error', role: 'alert' }, form.cwdError) : null),
              h('div', { className: 'dcs-field' },
                h('label', { className: 'dcs-label', htmlFor: 'dcs-new-message' }, t('new.message')),
                h('textarea', {
                  id: 'dcs-new-message',
                  className: 'dcs-textarea-field',
                  ref: messageRef,
                  rows: 5,
                  value: form.text,
                  placeholder: t('new.messagePlaceholder'),
                  spellCheck: false,
                  disabled: busy === true,
                  'aria-invalid': form.textError ? 'true' : undefined,
                  onChange: (event) => onChangeText(event.target.value),
                  onKeyDown: handleMessageKeyDown,
                }),
                h('span', { className: 'dcs-field-hint' }, t('new.hint')),
                form.textError ? h('span', { className: 'dcs-field-error', role: 'alert' }, form.textError) : null),
              error
                ? h(Notice, { t, tone: 'error', title: t('new.failed'), detail: error })
                : null,
              h('div', { className: 'dcs-form-actions' },
                h('button', {
                  type: 'button',
                  className: 'dcs-btn',
                  disabled: busy === true,
                  onClick: onCancel,
                }, t('new.cancel')),
                h('button', {
                  type: 'submit',
                  className: 'dcs-btn',
                  'data-variant': 'primary',
                  disabled: busy === true,
                },
                busy ? h('span', { className: 'dcs-spinner' }) : h(IconSend, { size: 13 }),
                busy ? t('new.starting') : t('new.start')))))));
    }

    /* ----------------------------------------------------------------------
     * Parallel dispatch pane (2+ selected sessions)
     * -------------------------------------------------------------------- */
    function DispatchPane(props) {
      const {
        t, selectedSessions, draft, busy, results, error, onDraftChange, onSend, onRetryFailed,
        onOpenSession, onToggleSelect, onBackToList,
      } = props;
      const count = selectedSessions.length;
      const rows = selectedSessions.map((session) => {
        const result = results ? results[session.id] : null;
        const statusInfo = describeSession(session);
        const title = sessionTitle(session, t);
        const okLabel = result && result.ok
          ? (result.mode === 'steer' ? t('dispatch.resultSteer') : (result.mode === 'new-turn' ? t('dispatch.resultNew') : t('dispatch.resultOk')))
          : '';
        return h('li', { key: session.id, className: 'dcs-dispatch-row' },
          h('div', { className: 'dcs-dispatch-main' },
            h('span', { className: 'dcs-check-wrap' },
              h('input', {
                type: 'checkbox',
                className: 'dcs-check',
                checked: true,
                'aria-label': t('dispatch.remove', { title }),
                onChange: () => onToggleSelect(session.id),
              })),
            h('div', { className: 'dcs-dispatch-info' },
              h('span', { className: 'dcs-dispatch-title', title }, title),
              h('div', { className: 'dcs-dispatch-meta' },
                h('span', { className: 'dcs-meta-item', title: session.cwd || t('list.noCwd') },
                  h(IconFolder, { size: 11 }),
                  h('span', { className: 'dcs-meta-text' }, shortCwd(session.cwd) || t('list.noCwd'))),
                session.model
                  ? h('span', { className: 'dcs-meta-item', title: session.model },
                    h(IconSparkle, { size: 11 }),
                    h('span', { className: 'dcs-meta-text' }, session.model))
                  : null,
                h(Pill, {
                  tone: statusInfo.tone,
                  label: sessionStatusLabel(statusInfo.key, t),
                  pulse: statusInfo.pulse,
                  dot: true,
                }))),
            h('div', { className: 'dcs-dispatch-actions' },
              h('button', {
                type: 'button',
                className: 'dcs-btn',
                'data-size': 'sm',
                onClick: () => onOpenSession(session.id),
              }, t('dispatch.open'), h(IconChevronRight, { size: 12 })))),
          result
            ? h('div', { className: 'dcs-dispatch-result' },
              result.ok
                ? h('span', { className: 'dcs-result-ok' }, h(IconCheck, { size: 12 }), okLabel)
                : h('span', { className: 'dcs-inline-error' },
                  h(IconWarning, { size: 12 }),
                  t('dispatch.perSessionError', { message: result.error || t('error.generic') })))
            : null);
      });

      let summary = null;
      if (!busy && results && count > 0) {
        let resolved = 0;
        let okCount = 0;
        for (const session of selectedSessions) {
          const result = results[session.id];
          if (!result) continue;
          resolved += 1;
          if (result.ok) okCount += 1;
        }
        if (resolved > 0) {
          const failedCount = count - okCount;
          const allOk = failedCount === 0 && resolved === count;
          summary = h(Notice, {
            t,
            tone: allOk ? 'success' : 'warn',
            title: allOk ? t('dispatch.sentAll', { n: count }) : t('dispatch.summary', { ok: okCount, failed: failedCount }),
            action: failedCount > 0
              ? {
                label: t('dispatch.retryFailed', { n: failedCount }),
                onClick: onRetryFailed,
                disabled: draft.trim() === '',
              }
              : undefined,
          });
        }
      }

      return h('div', { className: 'dcs-pane dcs-rightpane' },
        h('div', { className: 'dcs-thread' },
          h('div', { className: 'dcs-pane-head' },
            h('button', {
              type: 'button',
              className: 'dcs-btn dcs-back',
              'data-variant': 'ghost',
              'data-size': 'sm',
              onClick: onBackToList,
            }, h(IconChevronLeft, { size: 13 }), t('thread.backToList')),
            h('div', { className: 'dcs-pane-titlewrap' },
              h('h2', { className: 'dcs-pane-title' }, t('dispatch.title') + ' (' + count + ')'),
              h('p', { className: 'dcs-pane-subtitle' }, t('dispatch.subtitle', { n: count })))),
          h('div', { className: 'dcs-pane-scroll' },
            h('div', { className: 'dcs-dispatch-inner' },
              count < 2
                ? h(EmptyState, { icon: IconAgents, title: t('dispatch.none') })
                : h(Fragment, null,
                  h('h3', { className: 'dcs-section-title' }, t('dispatch.selected')),
                  h('ul', { className: 'dcs-dispatch-list' }, rows)),
              error
                ? h(Notice, { t, tone: 'error', title: error.title, detail: error.detail })
                : null,
              summary)),
          h(Composer, {
            t,
            value: draft,
            onChange: onDraftChange,
            onSend,
            busy: busy === true,
            sendLabel: t('dispatch.send', { n: Math.max(1, count) }),
            busyLabel: t('dispatch.sending', { n: Math.max(1, count) }),
            placeholder: t('dispatch.placeholder', { n: Math.max(1, count) }),
            hint: t('dispatch.hint'),
            ariaLabel: t('composer.aria'),
            disabled: count === 0,
          })));
    }

    /* ----------------------------------------------------------------------
     * The page: owns both polled resources (state + focused thread), all
     * mutations, selection/view state, and form drafts. Requests are guarded
     * per endpoint so polling never overlaps a request; a manual refresh or
     * post-mutation refresh queued during an in-flight poll runs immediately
     * after it instead of racing it.
     * -------------------------------------------------------------------- */
    function CodexSessionsPage(props) {
      const p = props || {};
      const t = typeof p.translate === 'function'
        ? p.translate
        : (typeof p.t === 'function' ? makeTranslate(p.t, null) : offlineTranslate);

      /* Polled data */
      const [sessions, setSessions] = useState([]);
      const [pendingApprovals, setPendingApprovals] = useState([]);
      const [status, setStatus] = useState({ ready: false, known: false, codexPath: '', activeThreads: 0 });
      const [defaults, setDefaults] = useState({ defaultCwd: '', readTurns: DEFAULT_TURNS });
      const [warnings, setWarnings] = useState([]);
      const [stateError, setStateError] = useState(null);
      const [stateLoaded, setStateLoaded] = useState(false);
      const [stateSettled, setStateSettled] = useState(0);
      const [refreshing, setRefreshing] = useState(false);

      const [focusedId, setFocusedId] = useState(null);
      const [threadData, setThreadData] = useState(null);
      const [threadError, setThreadError] = useState(null);
      const [threadLoaded, setThreadLoaded] = useState(false);
      const [fullThread, setFullThread] = useState(false);

      /* UI state */
      const [query, setQuery] = useState('');
      const [selectedIds, setSelectedIds] = useState(() => new Set());
      const [rightView, setRightView] = useState('thread');
      const [mobilePane, setMobilePane] = useState('list');
      const [drafts, setDrafts] = useState({});
      const [sendingIds, setSendingIds] = useState(() => new Set());
      const [interruptingIds, setInterruptingIds] = useState(() => new Set());
      const [notice, setNotice] = useState(null);
      const [dispatchText, setDispatchText] = useState('');
      const [dispatchBusy, setDispatchBusy] = useState(false);
      const [dispatchResults, setDispatchResults] = useState(null);
      const [dispatchError, setDispatchError] = useState(null);
      const [newSession, setNewSession] = useState({ cwd: '', text: '', cwdError: '', textError: '' });
      const [newSessionBusy, setNewSessionBusy] = useState(false);
      const [newSessionError, setNewSessionError] = useState(null);
      const [recentCwds, setRecentCwds] = useState(() => readRecentCwds());
      const [approvalBusy, setApprovalBusy] = useState({});
      const [approvalErrors, setApprovalErrors] = useState({});
      const [copied, setCopied] = useState(null);

      /* Mutable guards and refs */
      const aliveRef = useRef(true);
      const focusedIdRef = useRef(null);
      const readTurnsRef = useRef(DEFAULT_TURNS);
      const fullThreadRef = useRef(false);
      const stateFlightRef = useRef({ busy: false, again: false, seq: 0, applied: 0, abort: null });
      const threadFlightRef = useRef({ busy: false, again: false, seq: 0, applied: 0, abort: null });
      const resolvedApprovalsRef = useRef(new Set());
      const sendingIdsRef = useRef(new Set());
      const interruptingIdsRef = useRef(new Set());
      const selectionKeyRef = useRef('');
      const newStartRef = useRef(false);
      const dispatchSendRef = useRef(false);
      const approvalInFlightRef = useRef(new Set());
      const copyTimerRef = useRef(null);
      const prevSelectedCountRef = useRef(0);

      useEffect(() => {
        aliveRef.current = true;
        return () => {
          aliveRef.current = false;
          if (copyTimerRef.current) {
            clearTimeout(copyTimerRef.current);
            copyTimerRef.current = null;
          }
          const stateFlight = stateFlightRef.current;
          if (stateFlight && stateFlight.abort) {
            try { stateFlight.abort.abort(); } catch (error) { /* ignore */ }
          }
          const threadFlight = threadFlightRef.current;
          if (threadFlight && threadFlight.abort) {
            try { threadFlight.abort.abort(); } catch (error) { /* ignore */ }
          }
        };
      }, []);

      useEffect(() => { focusedIdRef.current = focusedId; }, [focusedId]);
      useEffect(() => { fullThreadRef.current = fullThread; }, [fullThread]);
      useEffect(() => { readTurnsRef.current = defaults.readTurns || DEFAULT_TURNS; }, [defaults.readTurns]);

      /* --- loaders: one in-flight request per resource, queued follow-up --- */
      const loadState = useCallback(async () => {
        const flight = stateFlightRef.current;
        if (flight.busy) {
          flight.again = true;
          return;
        }
        flight.busy = true;
        const seq = ++flight.seq;
        let controller = null;
        try { controller = new AbortController(); } catch (error) { controller = null; }
        flight.abort = controller;
        try {
          const raw = await api.state(controller ? controller.signal : undefined);
          if (!aliveRef.current) return;
          const normalized = normalizeStateResponse(raw);
          if (seq > flight.applied) {
            flight.applied = seq;
            setSessions(normalized.sessions);
            setPendingApprovals(normalized.pendingApprovals);
            setStatus(normalized.status);
            setDefaults(normalized.defaults);
            setWarnings(normalized.warnings);
            setStateError(null);
            setStateLoaded(true);
            setSelectedIds((prev) => {
              if (prev.size === 0) return prev;
              const valid = new Set(normalized.sessions.map((session) => session.id));
              let changed = false;
              const next = new Set();
              for (const id of prev) {
                if (valid.has(id)) next.add(id);
                else changed = true;
              }
              return changed ? next : prev;
            });
          }
        } catch (error) {
          if (!aliveRef.current || isAbortError(error)) return;
          setStateError(error);
        } finally {
          if (stateFlightRef.current === flight) {
            flight.busy = false;
            flight.abort = null;
          }
          if (aliveRef.current) {
            setStateSettled((value) => value + 1);
            if (flight.again) {
              flight.again = false;
              if (stateFlightRef.current === flight) void loadState();
            }
          }
        }
      }, []);

      const loadThread = useCallback(async (targetId) => {
        if (typeof targetId !== 'string' || targetId === '') return;
        const flight = threadFlightRef.current;
        if (flight.busy) {
          flight.again = true;
          return;
        }
        flight.busy = true;
        const seq = ++flight.seq;
        let controller = null;
        try { controller = new AbortController(); } catch (error) { controller = null; }
        flight.abort = controller;
        try {
          const full = fullThreadRef.current === true;
          const turns = full ? 100 : readTurnsRef.current;
          const raw = await api.thread(targetId, turns, controller ? controller.signal : undefined, full);
          if (!aliveRef.current || focusedIdRef.current !== targetId) return;
          const normalized = normalizeThreadResponse(raw);
          if (seq > flight.applied) {
            flight.applied = seq;
            setThreadData(normalized);
            setThreadError(null);
            setThreadLoaded(true);
          }
        } catch (error) {
          if (!aliveRef.current || isAbortError(error) || focusedIdRef.current !== targetId) return;
          setThreadError(error);
          setThreadLoaded(true);
        } finally {
          if (threadFlightRef.current === flight) {
            flight.busy = false;
            flight.abort = null;
          }
          if (aliveRef.current && flight.again) {
            flight.again = false;
            if (threadFlightRef.current === flight) {
              const nextId = focusedIdRef.current;
              if (typeof nextId === 'string' && nextId !== '') void loadThread(nextId);
            }
          }
        }
      }, []);

      /* --- polling: 2500ms state, 1200ms focused thread, paused while hidden --- */
      useEffect(() => {
        void loadState();
        const timer = setInterval(() => {
          if (isHidden()) return;
          void loadState();
        }, POLL_STATE_MS);
        return () => { clearInterval(timer); };
      }, [loadState]);

      useEffect(() => {
        const previousFlight = threadFlightRef.current;
        if (previousFlight && previousFlight.abort) {
          try { previousFlight.abort.abort(); } catch (error) { /* ignore */ }
        }
        threadFlightRef.current = { busy: false, again: false, seq: 0, applied: 0, abort: null };
        setThreadData(null);
        setThreadError(null);
        setThreadLoaded(false);
        if (typeof focusedId !== 'string' || focusedId === '') return undefined;
        void loadThread(focusedId);
        const timer = setInterval(() => {
          if (isHidden()) return;
          const current = focusedIdRef.current;
          if (typeof current === 'string' && current !== '') void loadThread(current);
        }, fullThread ? 3000 : POLL_THREAD_MS);
        return () => {
          clearInterval(timer);
          const flight = threadFlightRef.current;
          if (flight && flight.abort) {
            try { flight.abort.abort(); } catch (error) { /* ignore */ }
          }
        };
      }, [focusedId, loadThread, fullThread]);

      useEffect(() => {
        const onVisibility = () => {
          if (isHidden()) return;
          void loadState();
          const id = focusedIdRef.current;
          if (typeof id === 'string' && id !== '') void loadThread(id);
        };
        if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
          document.addEventListener('visibilitychange', onVisibility);
          return () => {
            if (typeof document.removeEventListener === 'function') document.removeEventListener('visibilitychange', onVisibility);
          };
        }
        return undefined;
      }, [loadState, loadThread]);

      useEffect(() => { setRefreshing(false); }, [stateSettled]);

      useEffect(() => {
        if (!notice || notice.tone === 'error') return undefined;
        const timer = setTimeout(() => {
          if (aliveRef.current) setNotice(null);
        }, 4500);
        return () => { clearTimeout(timer); };
      }, [notice]);

      useEffect(() => {
        if (typeof focusedId === 'string' && focusedId !== '') return;
        if (sessions.length === 0) return;
        setFocusedId(sessions[0].id);
      }, [focusedId, sessions]);

      const refreshBoth = useCallback(() => {
        void loadState();
        const id = focusedIdRef.current;
        if (typeof id === 'string' && id !== '') void loadThread(id);
      }, [loadState, loadThread]);

      /* --- derived views --- */
      const sessionById = useMemo(() => {
        const map = new Map();
        for (const session of sessions) map.set(session.id, session);
        return map;
      }, [sessions]);

      const threadApprovals = threadData && Array.isArray(threadData.pendingApprovals) ? threadData.pendingApprovals : null;
      const approvals = useMemo(() => {
        const order = [];
        const map = new Map();
        const add = (list) => {
          if (!Array.isArray(list)) return;
          for (const approval of list) {
            if (!approval) continue;
            const key = approval.requestId
              ? 'r:' + approval.requestId
              : 'anon:' + order.length + ':' + approval.threadId + ':' + approval.title;
            if (!map.has(key)) order.push(key);
            map.set(key, approval);
          }
        };
        add(pendingApprovals);
        add(threadApprovals);
        const result = [];
        for (const key of order) {
          const approval = map.get(key);
          if (!approval) continue;
          if (approval.requestId && resolvedApprovalsRef.current.has(approval.requestId)) continue;
          result.push(approval);
        }
        return result;
      }, [pendingApprovals, threadApprovals]);

      const approvalsByThread = useMemo(() => {
        const map = new Map();
        for (const approval of approvals) {
          if (!approval.threadId) continue;
          map.set(approval.threadId, (map.get(approval.threadId) || 0) + 1);
        }
        return map;
      }, [approvals]);

      const selectedSessions = useMemo(
        () => sessions.filter((session) => selectedIds.has(session.id)),
        [sessions, selectedIds],
      );
      const selectedCount = selectedSessions.length;
      const selectionKey = useMemo(
        () => selectedSessions.map((session) => session.id).sort().join('|'),
        [selectedSessions],
      );
      useEffect(() => {
        if (selectionKeyRef.current === selectionKey) return;
        selectionKeyRef.current = selectionKey;
        setDispatchResults(null);
        setDispatchError(null);
      }, [selectionKey]);

      const filteredSessions = useMemo(() => {
        const tokens = query.trim().toLowerCase().split(/\s+/).filter((token) => token !== '');
        if (tokens.length === 0) return sessions;
        return sessions.filter((session) => {
          const haystack = [
            session.name,
            session.preview,
            session.cwd,
            session.model,
            session.modelProvider,
            session.id,
            session.gitBranch,
          ].join(' ').toLowerCase();
          return tokens.every((token) => haystack.indexOf(token) >= 0);
        });
      }, [sessions, query]);

      const allFilteredSelected = filteredSessions.length > 0
        && filteredSessions.every((session) => selectedIds.has(session.id));

      const focusedSummary = useMemo(() => {
        if (typeof focusedId !== 'string' || focusedId === '') return null;
        const fromList = sessionById.get(focusedId) || null;
        const fromThread = threadData && threadData.thread && threadData.thread.id === focusedId
          ? threadData.thread
          : null;
        return mergeSession(fromList, fromThread);
      }, [focusedId, sessionById, threadData]);

      const cwdOptions = useMemo(() => {
        const seen = new Set();
        const list = [];
        const add = (value) => {
          const text = asString(value).trim();
          if (text !== '' && !seen.has(text)) {
            seen.add(text);
            list.push(text);
          }
        };
        for (const cwd of recentCwds) add(cwd);
        for (const session of sessions) add(session.cwd);
        add(defaults.defaultCwd);
        return list.slice(0, 24);
      }, [recentCwds, sessions, defaults.defaultCwd]);

      const focusedApprovalCount = typeof focusedId === 'string' && focusedId !== ''
        ? (approvalsByThread.get(focusedId) || 0)
        : 0;
      const canPickOther = sessions.some((session) => session.id !== focusedId);
      const currentDraft = typeof focusedId === 'string' && focusedId !== '' && typeof drafts[focusedId] === 'string'
        ? drafts[focusedId]
        : '';

      /* Switching to 2+ selections opens parallel dispatch; dropping below 2
       * leaves it. Explicit "open" actions can still return to a transcript
       * while keeping the selection. */
      useEffect(() => {
        const count = selectedCount;
        const previous = prevSelectedCountRef.current;
        prevSelectedCountRef.current = count;
        if (count >= 2 && previous < 2) {
          setRightView((view) => (view === 'new' ? view : 'dispatch'));
        } else if (count < 2) {
          setRightView((view) => (view === 'dispatch' ? 'thread' : view));
        }
      }, [selectedCount]);

      /* --- handlers --- */
      const handleRefresh = () => {
        setRefreshing(true);
        void loadState();
        const id = focusedIdRef.current;
        if (typeof id === 'string' && id !== '') void loadThread(id);
      };

      const handleLoadFull = () => {
        const id = focusedIdRef.current;
        if (typeof id !== 'string' || id === '') return;
        fullThreadRef.current = true;
        setFullThread(true);
      };

      const handleFocusSession = (id) => {
        if (typeof id !== 'string' || id === '') return;
        if (focusedIdRef.current !== id) {
          setNotice(null);
          setThreadData(null);
          setThreadError(null);
          setThreadLoaded(false);
          fullThreadRef.current = false;
          setFullThread(false);
        }
        focusedIdRef.current = id;
        setFocusedId(id);
        setRightView('thread');
        setMobilePane('thread');
      };

      const handleToggleSelect = (id) => {
        if (typeof id !== 'string' || id === '') return;
        setSelectedIds((prev) => {
          const next = new Set(prev);
          if (next.has(id)) next.delete(id);
          else next.add(id);
          return next;
        });
      };

      const handleSelectAll = (list) => {
        const ids = Array.isArray(list) ? list.map((session) => session.id) : [];
        if (ids.length === 0) return;
        setSelectedIds((prev) => {
          const allSelected = ids.every((id) => prev.has(id));
          if (allSelected) {
            const next = new Set(prev);
            for (const id of ids) next.delete(id);
            return next;
          }
          const next = new Set(prev);
          for (const id of ids) next.add(id);
          return next;
        });
      };

      const handleClearSelection = () => { setSelectedIds(new Set()); };

      const handleOpenDispatch = () => {
        if (selectedCount >= 2) setRightView('dispatch');
        setMobilePane('thread');
      };

      const handleOpenNew = () => {
        if (rightView !== 'new') {
          setNewSession({
            cwd: recentCwds[0] || defaults.defaultCwd || '',
            text: '',
            cwdError: '',
            textError: '',
          });
          setNewSessionError(null);
        }
        setRightView('new');
        setMobilePane('thread');
      };

      const handleCloseNew = () => {
        if (newSessionBusy) return;
        setNewSessionError(null);
        setNewSession({ cwd: '', text: '', cwdError: '', textError: '' });
        setRightView(selectedCount >= 2 ? 'dispatch' : 'thread');
        setMobilePane('list');
      };

      const handleChangeNewCwd = (value) => {
        setNewSession((prev) => Object.assign({}, prev, { cwd: value, cwdError: '' }));
      };

      const handleChangeNewText = (value) => {
        setNewSession((prev) => Object.assign({}, prev, { text: value, textError: '' }));
      };

      const handleStartSession = () => {
        if (newStartRef.current) return;
        const cwd = newSession.cwd.trim() || defaults.defaultCwd.trim();
        const text = newSession.text.trim();
        const cwdError = cwd === '' ? t('new.cwdRequired') : '';
        const textError = text === '' ? t('new.messageRequired') : '';
        if (cwdError !== '' || textError !== '') {
          setNewSession((prev) => Object.assign({}, prev, { cwdError, textError }));
          return;
        }
        newStartRef.current = true;
        setNewSessionBusy(true);
        setNewSessionError(null);
        void (async () => {
          try {
            const raw = await api.start(cwd, text);
            if (!aliveRef.current) return;
            const result = isObject(raw.result) ? raw.result : {};
            const threadId = asString(result.threadId);
            if (threadId === '') throw makeError('bad_response', 'start result has no threadId');
            const nextRecent = [cwd].concat(recentCwds.filter((entry) => entry !== cwd)).slice(0, MAX_RECENT_CWDS);
            setRecentCwds(nextRecent);
            writeRecentCwds(nextRecent);
            setNewSession({ cwd: '', text: '', cwdError: '', textError: '' });
            setNewSessionError(null);
            setSelectedIds(new Set());
            focusedIdRef.current = threadId;
            fullThreadRef.current = false;
            setFullThread(false);
            setThreadData(null);
            setThreadError(null);
            setThreadLoaded(false);
            setFocusedId(threadId);
            setRightView('thread');
            setMobilePane('thread');
            setNotice({ tone: 'success', title: t('new.created') });
            void loadState();
          } catch (error) {
            if (!aliveRef.current) return;
            setNewSessionError(errorMessage(error, t));
          } finally {
            newStartRef.current = false;
            if (aliveRef.current) setNewSessionBusy(false);
          }
        })();
      };

      const handleCopyId = () => {
        const id = focusedId;
        if (typeof id !== 'string' || id === '') return;
        if (typeof navigator === 'undefined' || !navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') return;
        try {
          const pending = navigator.clipboard.writeText(id);
          if (pending && typeof pending.then === 'function') {
            pending.then(() => {
              if (!aliveRef.current) return;
              setCopied('id');
              if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
              copyTimerRef.current = setTimeout(() => {
                copyTimerRef.current = null;
                if (aliveRef.current) setCopied(null);
              }, 1600);
            }, () => { /* clipboard denied */ });
          }
        } catch (error) {
          /* clipboard unavailable */
        }
      };

      const handleDraftChange = (value) => {
        const targetId = focusedId;
        if (typeof targetId !== 'string' || targetId === '') return;
        setDrafts((prev) => Object.assign({}, prev, { [targetId]: value }));
      };

      const handleSendSingle = () => {
        const targetId = focusedId;
        if (typeof targetId !== 'string' || targetId === '' || sendingIdsRef.current.has(targetId)) return;
        const source = typeof drafts[targetId] === 'string' ? drafts[targetId] : '';
        const text = source.trim();
        if (text === '') {
          setNotice({ tone: 'error', title: t('composer.failed'), detail: t('composer.empty') });
          return;
        }
        sendingIdsRef.current.add(targetId);
        setSendingIds((prev) => {
          const next = new Set(prev);
          next.add(targetId);
          return next;
        });
        setNotice(null);
        void (async () => {
          try {
            const raw = await api.send(targetId, text, 'auto');
            if (!aliveRef.current) return;
            const result = isObject(raw.result) ? raw.result : {};
            const mode = asString(result.mode);
            setDrafts((prev) => {
              // Keep any text the user typed while the request was in flight.
              if (prev[targetId] !== source) return prev;
              const next = Object.assign({}, prev);
              delete next[targetId];
              return next;
            });
            if (focusedIdRef.current === targetId) {
              const title = mode === 'steer'
                ? t('composer.sentSteer')
                : (mode === 'new-turn' ? t('composer.sentNew') : t('composer.sent'));
              setNotice({ tone: 'success', title });
            }
            refreshBoth();
          } catch (error) {
            if (!aliveRef.current) return;
            if (focusedIdRef.current === targetId) {
              setNotice({ tone: 'error', title: t('composer.failed'), detail: errorMessage(error, t) });
            }
          } finally {
            sendingIdsRef.current.delete(targetId);
            if (aliveRef.current) {
              setSendingIds((prev) => {
                if (!prev.has(targetId)) return prev;
                const next = new Set(prev);
                next.delete(targetId);
                return next;
              });
            }
          }
        })();
      };

      const handleInterrupt = () => {
        const targetId = focusedId;
        if (typeof targetId !== 'string' || targetId === '' || interruptingIdsRef.current.has(targetId)) return;
        interruptingIdsRef.current.add(targetId);
        setInterruptingIds((prev) => {
          const next = new Set(prev);
          next.add(targetId);
          return next;
        });
        setNotice(null);
        void (async () => {
          try {
            const raw = await api.interrupt(targetId);
            if (!aliveRef.current) return;
            const result = isObject(raw.result) ? raw.result : {};
            if (focusedIdRef.current === targetId) {
              if (result.interrupted === true) setNotice({ tone: 'success', title: t('composer.interruptedOk') });
              else setNotice({ tone: 'warn', title: t('composer.interruptedNone') });
            }
            refreshBoth();
          } catch (error) {
            if (!aliveRef.current) return;
            if (focusedIdRef.current === targetId) {
              setNotice({ tone: 'error', title: t('composer.interruptFailed'), detail: errorMessage(error, t) });
            }
          } finally {
            interruptingIdsRef.current.delete(targetId);
            if (aliveRef.current) {
              setInterruptingIds((prev) => {
                if (!prev.has(targetId)) return prev;
                const next = new Set(prev);
                next.delete(targetId);
                return next;
              });
            }
          }
        })();
      };

      const handleApproval = (requestId, decision) => {
        if (typeof requestId !== 'string' || requestId === '') return;
        if (approvalInFlightRef.current.has(requestId)) return;
        approvalInFlightRef.current.add(requestId);
        setApprovalBusy((prev) => Object.assign({}, prev, { [requestId]: decision }));
        setApprovalErrors((prev) => {
          if (!(requestId in prev)) return prev;
          const next = Object.assign({}, prev);
          delete next[requestId];
          return next;
        });
        void (async () => {
          try {
            await api.approval(requestId, decision);
            if (!aliveRef.current) return;
            resolvedApprovalsRef.current.add(requestId);
            setPendingApprovals((prev) => prev.filter((approval) => approval.requestId !== requestId));
            setThreadData((prev) => {
              if (!prev || !Array.isArray(prev.pendingApprovals)) return prev;
              if (!prev.pendingApprovals.some((approval) => approval.requestId === requestId)) return prev;
              return Object.assign({}, prev, {
                pendingApprovals: prev.pendingApprovals.filter((approval) => approval.requestId !== requestId),
              });
            });
            refreshBoth();
          } catch (error) {
            if (!aliveRef.current) return;
            // Already resolved elsewhere (another Codex client or a stale
            // poll): remove the card instead of claiming the session vanished.
            if (error && (error.code === 'not_found' || error.status === 404)) {
              resolvedApprovalsRef.current.add(requestId);
              setPendingApprovals((prev) => prev.filter((approval) => approval.requestId !== requestId));
              setThreadData((prev) => {
                if (!prev || !Array.isArray(prev.pendingApprovals)) return prev;
                if (!prev.pendingApprovals.some((approval) => approval.requestId === requestId)) return prev;
                return Object.assign({}, prev, {
                  pendingApprovals: prev.pendingApprovals.filter((approval) => approval.requestId !== requestId),
                });
              });
              refreshBoth();
              return;
            }
            setApprovalErrors((prev) => Object.assign({}, prev, { [requestId]: errorMessage(error, t) }));
          } finally {
            approvalInFlightRef.current.delete(requestId);
            if (aliveRef.current) {
              setApprovalBusy((prev) => {
                if (!(requestId in prev)) return prev;
                const next = Object.assign({}, prev);
                delete next[requestId];
                return next;
              });
            }
          }
        })();
      };

      const handleChangeDispatchText = (value) => {
        setDispatchText(value);
        if (dispatchError) setDispatchError(null);
      };

      const handleDispatchSend = (retry) => {
        if (dispatchSendRef.current) return;
        const text = dispatchText.trim();
        if (text === '') {
          setDispatchError({ title: t('dispatch.empty'), detail: '' });
          return;
        }
        const targets = [];
        if (retry === true) {
          for (const session of selectedSessions) {
            const result = dispatchResults ? dispatchResults[session.id] : null;
            if (!result || result.ok !== true) targets.push({ threadId: session.id, text });
          }
        } else {
          for (const session of selectedSessions) targets.push({ threadId: session.id, text });
        }
        if (targets.length === 0) {
          setDispatchError({ title: t('dispatch.noSessions'), detail: '' });
          return;
        }
        const retrying = retry === true;
        const selectionKeyAtSend = selectionKeyRef.current;
        dispatchSendRef.current = true;
        setDispatchBusy(true);
        setDispatchError(null);
        if (!retrying) setDispatchResults(null);
        void (async () => {
          try {
            const raw = await api.sendBatch(targets, 'auto');
            if (!aliveRef.current) return;
            if (selectionKeyRef.current !== selectionKeyAtSend) {
              refreshBoth();
              return;
            }
            if (!Array.isArray(raw.results)) throw makeError('bad_response', 'send-batch result has no results array');
            const byThread = new Map();
            for (const entry of raw.results) {
              if (!isObject(entry)) continue;
              const threadId = asString(entry.threadId);
              if (threadId === '' || byThread.has(threadId)) continue;
              if (entry.ok === true) {
                byThread.set(threadId, {
                  ok: true,
                  threadId,
                  mode: asString(entry.mode),
                  turnId: asString(entry.turnId),
                  status: asString(entry.status),
                  error: '',
                });
              } else {
                byThread.set(threadId, {
                  ok: false,
                  threadId,
                  mode: '',
                  turnId: '',
                  status: '',
                  error: entry.error !== undefined ? targetErrorText(entry.error, t) : t('error.generic'),
                });
              }
            }
            const batch = {};
            for (const target of targets) {
              batch[target.threadId] = byThread.get(target.threadId) || {
                ok: false,
                threadId: target.threadId,
                mode: '',
                turnId: '',
                status: '',
                error: t('dispatch.missingResult'),
              };
            }
            const previous = retrying && dispatchResults ? dispatchResults : {};
            const merged = Object.assign({}, previous, batch);
            setDispatchResults(merged);
            const allOk = selectedSessions.length > 0
              && selectedSessions.every((session) => merged[session.id] && merged[session.id].ok === true);
            if (allOk) {
              setDispatchText((current) => (current.trim() === text ? '' : current));
            }
            refreshBoth();
          } catch (error) {
            if (!aliveRef.current) return;
            if (selectionKeyRef.current !== selectionKeyAtSend) return;
            setDispatchError({ title: t('dispatch.failed'), detail: errorMessage(error, t) });
          } finally {
            dispatchSendRef.current = false;
            if (aliveRef.current) setDispatchBusy(false);
          }
        })();
      };

      const handleRetryThread = () => {
        const id = focusedIdRef.current;
        if (typeof id !== 'string' || id === '') return;
        setThreadError(null);
        setThreadLoaded(false);
        void loadThread(id);
      };

      const handlePickOther = () => {
        const other = sessions.find((session) => session.id !== focusedId);
        if (other) handleFocusSession(other.id);
      };

      /* --- header readiness and notices --- */
      let readyInfo;
      if (!stateLoaded) {
        readyInfo = stateError
          ? { tone: 'error', label: t('ready.failed'), title: '' }
          : { tone: 'idle', label: t('ready.connecting'), title: '' };
      } else {
        const running = status.activeThreads > 0 ? ' · ' + t('ready.running', { n: status.activeThreads }) : '';
        readyInfo = status.ready
          ? {
            tone: 'success',
            label: t('ready.ok') + running,
            title: status.codexPath ? t('ready.pathTitle', { path: status.codexPath }) : '',
          }
          : {
            tone: 'error',
            label: t('ready.notReady') + running,
            title: status.codexPath ? t('ready.pathTitle', { path: status.codexPath }) : '',
          };
      }

      const noticeItems = [];
      if (stateError && stateLoaded) {
        noticeItems.push(h(Notice, {
          key: 'state-stale',
          t,
          tone: 'warn',
          title: t('notice.staleList'),
          detail: errorMessage(stateError, t),
          action: { label: t('error.retry'), onClick: handleRefresh, disabled: refreshing === true },
          dismissLabel: t('error.dismiss'),
        }));
      }
      const shownWarnings = warnings.slice(0, MAX_WARNINGS);
      for (let index = 0; index < shownWarnings.length; index += 1) {
        noticeItems.push(h(Notice, {
          key: 'warning-' + index,
          t,
          tone: 'warn',
          title: shownWarnings[index],
        }));
      }
      if (warnings.length > shownWarnings.length) {
        noticeItems.push(h('div', { key: 'warnings-more', className: 'dcs-muted' },
          t('notice.warningsMore', { n: warnings.length - shownWarnings.length })));
      }

      /* --- right pane selection --- */
      let rightPane;
      if (rightView === 'new') {
        rightPane = h(NewSessionPane, {
          t,
          cwdOptions,
          defaultCwd: defaults.defaultCwd,
          form: newSession,
          busy: newSessionBusy === true,
          error: newSessionError,
          onChangeCwd: handleChangeNewCwd,
          onChangeText: handleChangeNewText,
          onSubmit: handleStartSession,
          onCancel: handleCloseNew,
          onBackToList: () => setMobilePane('list'),
        });
      } else if (rightView === 'dispatch') {
        rightPane = h(DispatchPane, {
          t,
          selectedSessions,
          draft: dispatchText,
          busy: dispatchBusy === true,
          results: dispatchResults,
          error: dispatchError,
          onDraftChange: handleChangeDispatchText,
          onSend: () => handleDispatchSend(false),
          onRetryFailed: () => handleDispatchSend(true),
          onOpenSession: handleFocusSession,
          onToggleSelect: handleToggleSelect,
          onBackToList: () => setMobilePane('list'),
        });
      } else {
        rightPane = h(ThreadPane, {
          t,
          focusedId,
          summary: focusedSummary,
          threadData,
          threadError,
          loading: typeof focusedId === 'string' && focusedId !== '' && !threadLoaded,
          stateLoaded,
          stateError,
          bootLoading: !stateLoaded,
          refreshing: refreshing === true,
          pendingApprovalCount: focusedApprovalCount,
          selectedCount,
          draft: currentDraft,
          sending: typeof focusedId === 'string' && sendingIds.has(focusedId),
          interrupting: typeof focusedId === 'string' && interruptingIds.has(focusedId),
          fullThread,
          onLoadFull: handleLoadFull,
          notice,
          onDraftChange: handleDraftChange,
          onSend: handleSendSingle,
          onInterrupt: handleInterrupt,
          onDismissNotice: () => setNotice(null),
          onBackToList: () => setMobilePane('list'),
          onRetry: focusedId ? handleRetryThread : handleRefresh,
          onOpenDispatch: handleOpenDispatch,
          onOpenNew: handleOpenNew,
          onPickOther: handlePickOther,
          canPickOther,
          copied,
          onCopyId: handleCopyId,
        });
      }

      return h('div', { className: 'dcs-root', 'data-pane': mobilePane },
        h('style', { key: 'dcs-style' }, STYLE_CSS),
        h('header', { className: 'dcs-header' },
          h('div', { className: 'dcs-header-inner' },
            h('div', { className: 'dcs-header-main' },
              h('div', { className: 'dcs-heading' },
                h('h1', { className: 'dcs-title' }, t('panel')),
                h('span', { className: 'dcs-ready', title: readyInfo.title || undefined },
                  h(StatusDot, { tone: readyInfo.tone, pulse: readyInfo.tone === 'idle' && !stateError }),
                  h('span', null, readyInfo.label))),
              h('div', { className: 'dcs-header-actions' },
                h('button', {
                  type: 'button',
                  className: 'dcs-btn',
                  'data-size': 'sm',
                  disabled: refreshing === true,
                  onClick: handleRefresh,
                  title: t('header.refresh'),
                },
                h('span', { className: 'dcs-icon', 'aria-hidden': true },
                  refreshing ? h('span', { className: 'dcs-spinner' }) : h(IconRefresh, { size: 14 })),
                t('header.refresh')),
                h('button', {
                  type: 'button',
                  className: 'dcs-btn',
                  'data-variant': 'primary',
                  'data-size': 'sm',
                  onClick: handleOpenNew,
                }, h(IconPlus, { size: 14 }), t('header.newSession')))),
            h('div', { className: 'dcs-search' },
              h(IconSearch, { size: 15 }),
              h('input', {
                type: 'text',
                value: query,
                placeholder: t('header.searchPlaceholder'),
                'aria-label': t('header.search'),
                enterKeyHint: 'search',
                autoComplete: 'off',
                spellCheck: false,
                onChange: (event) => setQuery(event.target.value),
              }),
              query !== ''
                ? h('button', {
                  type: 'button',
                  className: 'dcs-search-clear',
                  'aria-label': t('header.clearSearch'),
                  title: t('header.clearSearch'),
                  onClick: () => setQuery(''),
                }, h(IconClose, { size: 13 }))
                : null),
            noticeItems.length > 0
              ? h('div', { className: 'dcs-notices' }, noticeItems)
              : null)),
        h(ApprovalTray, {
          t,
          approvals,
          sessionById,
          focusedThread: focusedSummary,
          busyMap: approvalBusy,
          errors: approvalErrors,
          onOpenThread: handleFocusSession,
          onDecide: handleApproval,
        }),
        h('div', { className: 'dcs-body' },
          h(SessionListPane, {
            t,
            sessions,
            filtered: filteredSessions,
            total: sessions.length,
            query,
            onQueryChange: setQuery,
            selectedIds,
            onToggleSelect: handleToggleSelect,
            onSelectAll: handleSelectAll,
            allFilteredSelected,
            focusedId,
            onFocus: handleFocusSession,
            approvalsByThread,
            stateLoading: !stateLoaded,
            stateError: stateLoaded ? null : stateError,
            stateLoaded,
            onRefresh: handleRefresh,
            onOpenNew: handleOpenNew,
            selectedCount,
            onOpenDispatch: handleOpenDispatch,
            onClearSelection: handleClearSelection,
            refreshing: refreshing === true,
          }),
          rightPane));
    }

    /* ----------------------------------------------------------------------
     * Client plugin body: locale dictionaries + sidebar entry + main panel.
     * -------------------------------------------------------------------- */
    function apply(ctx) {
      const readActive = () => {
        try {
          const snapshot = ctx.locale && typeof ctx.locale.getLocale === 'function' ? ctx.locale.getLocale() : null;
          return snapshot && typeof snapshot.active === 'string' ? snapshot.active : 'zh';
        } catch (error) {
          return 'zh';
        }
      };
      let rawT = null;
      try {
        rawT = ctx.locale && typeof ctx.locale.bind === 'function' ? ctx.locale.bind(NS) : null;
      } catch (error) {
        rawT = null;
      }
      const translate = makeTranslate(rawT, readActive);
      ctx.effect(() => ctx.locale.register(NS, { zh: DICTS.zh, en: DICTS.en }), 'codex-sessions: dictionaries');
      ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
        name: 'sidebar.panellist',
        id: PANEL_ID,
        order: 30,
        label: () => translate('panel'),
        locale: NS,
      }, CodexSessionsIcon));
      ctx.slots.inject('main', () => ctx.slots.register({
        name: 'main',
        key: PANEL_ID,
        locale: NS,
        inject: () => ({ translate }),
      }, CodexSessionsPage));
    }

    return {
      inject: ['locale', 'slots'],
      apply,
    };
  },
});
