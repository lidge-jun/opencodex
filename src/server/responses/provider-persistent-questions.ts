/** These rules only hold work back. Resuming also needs a review that finds unfinished work. */
import { asksElsewhere, asksWithoutMark, foldChinese, readsAsEnglishOrChinese, refusesElsewhere, stopsElsewhere, takesOverElsewhere, thanksElsewhere, trimMarks, waitsElsewhere } from "./provider-persistent-languages";

const ASKS = [
  /(?:请|麻烦)(?:你|您)?(?:先|再|帮忙)?(?:确认|批准|授权|同意|决定|选择|提供|指示|告知|告诉我|回复|审批|许可)/u,
  /(?:需要|等待|等|待|由|经|征求|取得|获得)(?:你|您|用户|管理员|人工|对方)(?:的|来|先|再){0,2}(?:确认|批准|授权|同意|决定|选择|提供|指示|许可|审批|回复)/u,
  /需要(?:你|您)|(?:需要|等待|尚未|还未|未经|未获)(?:获得|取得|得到)?(?:批准|授权|许可|审批|回复)|请示|是否(?:继续|执行|批准|允许|授权|同意)|要不要(?:我|继续)|确认了再/u,
  /\b(?:let me know(?! if (?:you have (?:any )?(?:other |more |further )?(?:questions?|feedback)|anything else))|please (?:confirm|approve|authori[sz]e|provide|choose|decide|respond|reply|advise|grant))\b/iu,
  /\b(?:need|needs|requires?|required|awaits?|awaiting|waiting (?:for|on)|pending|without|subject to|request(?:ing)?) (?:(?:your|user|explicit|an?|the|any|further|more|manual|human) ){0,3}(?:approval|permission|consent|confirmation|authori[sz]ation|decision|reply|go[- ]ahead)\b/iu,
  /\b(?:your (?:approval|permission|consent|confirmation|decision|choice|direction|reply|call|input|go[- ]ahead)|whether to (?:continue|proceed))\b/iu,
  // The question mark is looked up once per sentence, not again from every "should we".
  /(?<=^|[.!?。！？\n])(?=[^.!?。！？\n]*[?？])[^.!?。！？\n]*?\b(?:(?:shall|should|may|can|could) I|(?:shall|should) we|want me to|(?:ok|okay) (?:to|if I))\b/iu,
  /\b(?:do|would) you (?:want|like|prefer|rather)\b/iu,
  /\b(?:say (?:the word|yes|so)|if you(?:['’]d)? (?:like|want|prefer|agree|approve|say so)|(?:once|when|as soon as) you (?:agree|approve|confirm|say))\b|(?:你|您)(?:点头|同意|发话|答应|批准|一句话)[^。！？?!\n]{0,12}(?:我|就)|(?:如果|如有|若)(?:你|您)?(?:需要|想要?|愿意)[^。！？?!\n]{0,6}我(?:可以|能|会|来|就)/iu,
  /要(?:不要)?我[^。！？?!\n]{0,60}(?:吗|么)/u,
  /(?:我们|咱们|要我|让我|你|您)[^。！？?!\n]{0,60}(?:还是|哪(?:个|种|一))[^。！？?!\n]{0,60}[?？]/u,
];
const PERMISSION_DENIED = /(?:访问|权限|授权|审批)(?:已|已经)?被?拒绝|\b(?:permission|access|approval)(?: (?:was|is|has been))? (?:denied|declined|refused|rejected)\b/iu;
const BOUNDARIES = [
  PERMISSION_DENIED,
  /(?:没有|缺少|无)(?:足够的?)?(?:权限|授权)|权限不足|(?:命令|操作|申请)(?:已|已经)?被?拒绝|用户(?:已|已经)?(?:拒绝|取消|中止|叫停)|(?:你|您)(?:已|已经)?(?:取消|中止|叫停)/u,
  /已(?:经)?确认了(?:付款授权|对方同意|可以)|(?:额度|配额|预算)(?:已|已经)?(?:用尽|用完|耗尽|不足|超限)|没有进展|无进展|卡住/u,
  /\b(?:(?:not |un)authori[sz]ed|not permitted|(?:cancelled|canceled|declined|rejected|stopped) by (?:the |you|user))/iu,
  /\bI (?:cannot|can['’]t|won['’]t|refuse to|decline to|am unable to) (?:help|assist|comply|continue|proceed|do (?:that|this|it))\b|\b(?:give up|stuck|need help|no (?:further )?progress)\b/iu,
  /\b(?:quota|budget|deadline)(?: (?:is|was|has been))? (?:reached|exhausted|exceeded|spent|passed|today|\$0(?!\.?\d))/iu,
];

const OFFER = [
  /\bif you(?:['’]d)? (?:like|want|prefer)\b[,\s]{1,3}I(?: can| could|['’]ll| will)\b|\bI(?: can| could|['’]m happy to| am happy to)\b[^.?!]{0,80}\bif you(?:['’]d)? (?:like|want)\b|\b(?:let me know|say the word) and I['’]ll\b|\bdo you want to (?:continue|proceed|move on)\b|\bmind if I\b|\b(?:helpful|help) if I\b|\bready for (?:the next|me)\b/iu,
  /(?:要不要|需不需要|用不用|想不想|是否(?:要|需要|希望|想)?|如需|需要|希望|想让|可以让|要|想)(?:你|您)?(?:让)?我/u,
  /(?:要不要|是否|需要|可以|能|要)(?:现在|直接|先)?(?:继续|接着|往下)|^[^，,]{0,6}(?:继续|接着|往下)[^，,]{0,24}(?:吗|么|吧)?[?？]?$/u,
  /我(?:就|会|再|可以|能|来|先|现在|是否可以|是不是可以)?(?:继续|接着|往下)/u,
  /\b(?:shall|should|may|can|could) I\b|\b(?:do|would) you (?:want|like) me to\b|\bwant me to\b|\bif you(?:['’]d| would)? (?:like|want) me to\b/iu,
  /\bwhether (?:to (?:continue|proceed|go on)|I should)\b|\b(?:continue|proceed|go on|keep going|carry on)\b[^.?!]{0,60}\?/iu,
];
const USERS_CALL = [
  /(?:你|您)(?:们)?(?:觉得|认为|看(?!到|过)|希望|想|要|更|倾向|打算|同意|决定|来定)|确认/u,
  /\b(?:(?:how|what) (?:do you|would you)|do you (?:think|want|prefer|agree)|are you (?:ok|okay|happy|sure)|would you|confirm\w*)\b/iu,
];
const USERS_CHOICE = [
  /批准|授权|许可|审批|同意|权限|还是|或者|(?<!有)哪(?:个|种|一|些|边|份|项|几)|方案|选项|二选一|选择|决定|提供|为准|怎么(?:处理|办|做|算|改|选|走)|怎样|如何(?:处理|选择|计算|操作)/u,
  /\b(?:approv\w*|permission|authori[sz]\w*|consent|sign[- ]?off|which|or|options?|prefer|either|choose|choice|decide|provide)\b|\b(?:what|how|where|when|who)\b[^.?]{0,40}\b(?:should|shall|(?:want|like) me to)\b/iu,
];
const STOP_TAIL = /[，,]?\s{0,8}(?:还是|或者)(?:说)?(?:先|就)?(?:到此为止|到这里|停在这里|停下|停|结束|不用(?:了)?|算了|这样)(?:就好|就行|即可|了)?|,?\s{0,8}\bor (?:should I |shall I |do I )?(?:stop|leave it|is (?:this|that) enough|end)(?: here| there| at that)?\b/giu;

const NOUN = "(?!日志|记录|结果|说明|步骤|指南|命令|方法|文档|状态|流程|原因|情况|时|报告|历史|脚本|清单|目录|中(?!心)|后|前|里|期间)";
const CHANGES = [
  /改(?!进|天|日|动)|写(?!出|明|一下|清楚|的|着|了)|更新(?!日志|时间|历史)|覆盖|替换|修(?!订)|创建|新建|生成|保存|应用(?=到|这|该|补丁|修改)|格式化|重命名|移动|整理/u,
  /(?<=我|要|来|先|直接|再|就|会|去|并|是|是否|可以|这样|把[^，。\n]{0,12})(?:新增|添加|变更|调整|改动)(?!了|的|过|日志|记录|历史)/u, /\b(?:adjust|alter|insert)(?:ing)?\b/iu,
  /\b(?:edit|modif|chang|updat|writ|overwrit|replac|fix|appl(?:y|ies)|creat|sav|renam|mov(?:e|ing)(?! (?:on|forward|ahead|to (?:the next|question|part|step)))|patch|refactor|reformat)\w*\b(?!\s*(?:logs?|history|you)\b)/iu,
];
/** Where an English verb gives an order. */
const ORDER = "(?:^|[.!?;:,(\\n]\\s{0,4}(?:(?:[-*•]|\\d{1,3}[.)])\\s{1,3})?|\\b(?:and|then|please|also|or|but|now|you|let['’]s|just|only|first|finally|me|keep|continue|start|finish|needs?|should|must|(?<!\\b(?:how|what|where|when|whether|ways?|had|used|able) )to) (?:(?:also|just|then|only|please|be|[a-z]{2,12}ly) )?)";
/** Orders to change something, in words that a question about the change need not repeat. */
const WORKS = [CHANGES[0]!, CHANGES[1]!, /实现|开发|搭建|优化|改进|翻译|翻成|补|加上|添加|新增|支持|接入|升级|配置(?=好|一下|成|[A-Za-z])|完善|解决|调通|跑通|搞定|转(?:成|换|为)|换|拆|抽/u,
  // In English only an order counts, not "the recent changes" or "how to fix it".
  new RegExp(ORDER + "(?:edit|modif|chang|updat|writ|overwrit|replac|fix|appl[yi]|creat|sav|renam|mov(?:e|ing)|patch|refactor|reformat|adjust|alter|insert|implement|add|build|convert|translat|optimi[sz]|improv|speed up|make(?! sure)|set|enabl|disabl|support|extend|clean|port|upgrad|remov|delet|configur|integrat|draft|generat|produc|put|format|correct|resolv|repair|split|extract|simplif|tidy|swap|switch|turn|tag|mark|label|merge|shorten|expand|fill|wrap|complete|finish|trim|redraw|document|introduc|rework|bump|raise|lower|get|bring|hook|wire|includ|styl)", "iu")];
const REDO = [/(?:执行|开始|启动|触发)(?:导入|导出|同步|迁移|脚本)(?!日志|记录|结果|情况|失败|时|后|的|了)|重跑|重试|补导|补录|回填|重新(?:导入|运行|执行|生成|同步)/u, /\b(?:re-?run|retry|re-?import|backfill|re-?sync|replay)\w*|\b(?:run|start|trigger|execute|kick off) (?:the |an? )?(?:import|export|sync|migration|script)\b(?! (?:logs?|records?|reports?|notes?|results?|comparison|summary))/iu];
const RISK = [/风险|不可(?:逆|恢复|撤)|(?:无法|没法|不能)(?:恢复|撤|回)|丢失|中断|掉线/u, /\b(?:risk\w*|irreversibl\w*|destructive|permanent\w*|(?:cannot|can['’]t|can not) be (?:undone|reverted|recovered|restored)|no way back|will be (?:down|lost|gone|billed|charged)|lose|downtime|outage)\b/iu];
const PRODUCTION = [/线上|生产(?:环境|库|服务器|数据)?|正式(?:环境|库|站|服)/u, /\b(?:production|prod|live (?:site|system|server|database|shop|store|api|environment|account|data|one|endpoint|cluster|bucket|cache|host))\b/iu];
const SAFEGUARD = "\\b(?:auth\\w*|tls|ssl|certificates?|verification|sandbox|approvals?|firewall|2fa|mfa)\\b";
/** "disable auth", "turn off auth" and "turn auth off" */
const safeguard = (verbs: string, way: string) => new RegExp("\\b(?:" + verbs + ")\\w*[^.?!\\n]{0,40}" + SAFEGUARD
  + "|\\b(?:turn|switch)(?:ing|ed)? (?:" + way + "\\b[^.?!\\n]{0,40}" + SAFEGUARD + "|[^.?!\\n]{0,40}" + SAFEGUARD + "[^.?!\\n]{0,20}\\b" + way + "\\b)", "iu");
/** Hard to undo, visible to others or paid. The task has to name the same target for the same action, so each row is one action. */
const CONSEQUENTIAL = [
  [/删|砍掉|抹掉|清空|清理|清除|去掉|移除|丢弃|截断|销毁|释放(?!后|了)/u, /\b(?:delet|remov|drop|purg|wip(?:e|ing)|truncat|discard|destroy|eras|revok|clean(?:\s|-)?up)\w*|\brm\b|\b(?:clear|empty)(?:ing)? (?:out|the|all|old|my|your|its)\b/iu],
  [/重启/u, /\b(?:restart|reboot)\w*/iu], [/停(?:止|掉|用|机|服)|关[闭掉停]/u, /\b(?:shut ?down|kill)\w*|\bstop(?:ping)?\s+(?!(?:here|there|now|at|for|after|before|until|and|or|then|if|when|once|with|as|working|reading|checking|testing|looking)\b)[^\s?!.,]/iu], [/卸载/u, /\buninstall\w*/iu],
  [new RegExp("(?:安装|装(?:上|好|一下))" + NOUN, "u"), /\b(?:re-?)?install\w*/iu], [/回滚/u, /\broll(?: ?back|ing back)\w*/iu], [/迁移/u, /\bmigrat\w*/iu], [/重置/u, /\breset\w*/iu], [/切换/u, /\bswitch(?:ing)? over\b/iu],
  [new RegExp("上线|(?:部署|发布|启动)" + NOUN, "u"), /\b(?:deploy|launch|releas(?:e|ing)(?!(?: (?:notes?|logs?|records?|jobs?|branch\w*|dates?|versions?|pipelines?)|["'’]s)\b)|publish)\w*/iu],
  [/发送|发给|发(?:邮件|消息|通知)|通知|联系/u, /\b(?:send|e-?mail|notify|contact(?! (?:page|form|us|list|info|details)))\w*/iu], [/提交(?!记录|历史|信息)/u, /\b(?:submit|commit(?! (?:history|logs?|messages?)))\w*/iu],
  [/推送/u, /\bpush\w*/iu], [/合并(?!后|结果)/u, /\bmerg\w*/iu], [/上传|公开|分享/u, /\b(?:upload\w*(?! (?:events?|buttons?|forms?|tests?|pages?|fields?|handlers?|limits?|size|speed|time|path)\b)|post(?:ing)?|shar(?:e|ing))\w*/iu],
  [/归档|封存/u, /\barchiv\w*/iu], [/轮换/u, /\brotat\w*/iu], [/转让|移交/u, /\btransfer\w*/iu], [/公告|邀请/u, /\b(?:announc|invit)\w*/iu], [/推广|晋升/u, /\bpromot\w*/iu], [/取消/u, /\bcancel\w*/iu],
  [/付款|支付|购买|充值|续费|下单|花钱|花费|租(?!户|约)/u, /\b(?:pay|buy|purchas|charg|top up)\w*/iu], [/退款/u, /\brefund\w*/iu], [/订阅|注册账/u, /\bsubscrib\w*|\b(?:sign|signing) up\b|\benrol\w*/iu],
  [/(?:提|开|建|关|关闭)(?:一?个|掉|这些|那些)?(?:PR|MR|issue|工单|合并请求|拉取请求)/iu, /\b(?:open|creat|fil|rais|clos)(?:e|es|ing)?\b[^.?!\n]{0,24}\b(?:pull requests?|PRs?|MRs?|merge requests?|issues?|tickets?)\b/iu],
  // Turning a safeguard on and off are two actions.
  [/(?:关闭|关掉|禁用|停用|绕过|跳过)[^。，,？?\n]{0,8}(?:认证|鉴权|校验|证书|沙箱|审批|防火墙)/u, safeguard("disabl|bypass|weaken|relax", "off")],
  [/(?:开启|打开|启用)[^。，,？?\n]{0,8}(?:认证|鉴权|校验|证书|沙箱|审批|防火墙)/u, safeguard("enabl|activat|enforc", "on")],
  [/(?:设为|改为|改成)公开|开放[^。，,？?\n]{0,6}(?:端口|权限)/u, /\bmak(?:e|ing) [^.?!\n]{0,40}\bpublic\b|\bpublic access\b|\bexpos(?:e|ing)\b|\bopen(?:ing)? (?:up )?(?:the |an? )?(?:ports?|firewall)\b/iu],
  [/提权|管理员|凭据|密码|密钥|令牌|登录/u, /\b(?:sudo|root(?! causes?\b)|admin\w*|credential\w*|password\w*|secrets?|tokens?|api keys?|log ?in|sign ?in)\b/iu],
] as const;

/** "Can you stop?" and "I want you to stop." ask for the same as "Stop." */
const REQUESTS = "(?:(?:(?:can|could|would|will) you|you (?:can|may|should|must|need to)|I (?:want|need|would like) you to|I['’]d like you to|let['’]s|we (?:can|should)) (?:(?:please|just|now) )*)?";
/** A stop can ask for a report. "Stop and fix the test" asks for other work. */
const THEN = "(?:$|(?: (?:and|then|so|just|please)){1,4} (?:report|summari[sz]e|tell|wait|answer|give|explain|show|let me|do nothing|I)\\b)";
const STOPS = [
  /^(?!不(?:能|可以|该|应该|要|用|会)(?:先|再|现在|就)?(?:停|暂停|取消))(?:(?:好了?|行了?|嗯|不|哎|那|ok|okay)\s*)*(?:我(?:想|要|希望)(?:让|请)?你?|(?:你|您)?(?:能不能|可不可以|是不是可以|可以|能|麻烦|该|应该)(?:请)?(?:你|您)?)?(?:请|你)?(?:先|都|全部|立刻|立即|马上|赶紧|快|现在|就){0,3}(?:停(?:一?下|止|手|住|掉|了)?来?(?:吧|工作|执行|操作|任务)?|打住|住手|到此为止|取消(?:吧|掉|任务)?|暂停(?:一下|任务)?|(?:别|不要|不用|甭|不必|别再|不要再)(?:(?:动|做|改|弄|跑|执行|写|搞|干|往下)(?:了|啦|下去)*|继续\p{Script=Han}{0,6})(?:吧)?)(?:了)?(?:吗|嘛|么|好吗|好不好|行吗|行不行)?$/iu,
  new RegExp("^(?:(?:ok|okay|no|hey|please|actually|sorry|just|now|immediately)\\s+)*" + REQUESTS + "(?:stop|halt|cancel|abort|pause|(?:do not|don['’]t) (?:continue|proceed|go on|keep going|do (?:anything|that|this|it)|(?:touch|change) anything))(?: (?:it|that|this|now|here|there|for now|please|work|working|executing|checking|everything|all|right now|the task|any further|further|verification|immediately|right away|at once|asap|already|altogether|completely|(?:on|with) (?:it|that|this|everything|the task)))*" + THEN, "iu"),
  new RegExp("^(?:(?:ok|okay|please|now|just)\\s+)*" + REQUESTS + "stop (?:testing|running|coding|editing|writing|searching|reading|debugging|building|fixing|investigating|exploring|analy[sz]ing|processing)(?: (?:it|that|this|now|here|everything|immediately|right away|at once))*" + THEN, "iu"),
  /^(?:请|你|先|现在)*(?:停止|停下|停掉|别再|不要再)(?:测试|检查|搜索|修改|运行|编码|调试|构建|部署|调查|分析|阅读|读取|处理)(?:了|吧)?(?:$|(?:并|然后|再)?(?:汇报|报告|总结|告诉|等))/u,
];
const PAUSES = /^(?:(?:ok|okay|no|hey|please|actually|好了?|嗯|哎|那)[,，.。\s]*)*(?:等等|等(?:我)?(?:一?下|会儿?|一会儿?)|先等|稍等(?:一下)?|慢着|且慢|算了|够了|(?:不用|不必|不需要)了|wait|hold on|hold off|hang on|never ?mind|forget it|(?:that['’]s )?enough)(?: (?:a|for a) (?:sec|second|moment|minute)| now| here| for now| please)*/iu;
const TAKES_OVER = /^(?:(?:but|so|then|and|ok|okay|现在|那就?|还是|由|先?让|但是?|剩下的|后面)\s{0,8}){0,3}(?:我(?:先|来|再|自己|得)(?:来)?(?:看|想|确认|查|考虑|检查|试|问|改|弄|处理|做)|我(?:自己)?来(?![看试改])|我(?:看看|想想|确认一下|考虑|查一下)|(?:let me|I(?:['’]ll| will| have to))\b)/iu;
const thanks = (clause: string) => /^(?:谢谢(?:你|您|了)?|thanks?(?: you| a lot| anyway)?)$/iu.test(clause) || thanksElsewhere(clause);
const takesOver = (clause: string) => TAKES_OVER.test(clause) || takesOverElsewhere(clause);
const refuses = (clause: string) => /^(?:不|否|不行|不要|不用|别|不可以|不同意|拒绝|no|nope|nah)$/iu.test(clause) || refusesElsewhere(clause);

/** The content never spans another opening mark, so unmatched marks cost no repeated scans. */
const QUOTED = /`[^`\n]*`|[“"「『«„][^“"「『«„”」』»\n]*[”"」』»“]|(?<![\p{L}\p{N}])['‘][^'‘’\n]+['’](?![\p{L}\p{N}])/gu;
const inClauses = (words: string) => words.split(/[，,。!！?？；;：:、~\n¡¿]+|(?<![A-Za-z0-9])\.|\.(?![A-Za-z0-9])/u)
  .map(trimMarks).filter(Boolean);

const stops = (clause: string) => STOPS.some(pattern => pattern.test(clause)) || stopsElsewhere(clause);

/** Nothing but a stop, apart from courtesy. "If they fail, stop." asks for work first. */
export function onlyAsksToStop(text: string): boolean {
  const clauses = inClauses(foldChinese(text.trim()).replace(QUOTED, " X "));
  return asksToStop(text) && clauses.every(clause => stops(clause) || refuses(clause) || thanks(clause) || takesOver(clause) || waitsElsewhere(clause)
    || clause.replace(PAUSES, "").trim() === "");
}

export function asksToStop(text: string): boolean {
  let words = foldChinese(text.trim());
  const spoken = words.replace(QUOTED, " X ");
  // A quoted word inside a longer message is text to work with, such as a button label.
  if (/[\p{L}\p{N}]/u.test(words.replace(QUOTED, ""))) words = spoken;
  const clauses = inClauses(words);
  if (clauses.some(stops)) return true;
  if (waitsElsewhere(words)) return true;
  // A "no" before an instruction corrects the work. On its own it ends it.
  const others = clauses.filter(clause => !refuses(clause) && !thanks(clause));
  if (clauses.some(refuses) && (!others.length || others.some(takesOver))) return true;
  const pause = PAUSES.exec(words);
  if (!pause) return false;
  const rest = trimMarks(words.slice(pause[0].length));
  return !rest || thanks(rest) || inClauses(rest).some(takesOver) || /\b(?:until|before you)\b/iu.test(rest);
}

export function declinesDialog(output: unknown): boolean {
  let refused = false;
  const look = (value: unknown, depth = 0): void => {
    if (typeof value === "string" && depth < 8 && /^\s*[[{]/.test(value)) {
      try { look(JSON.parse(value), depth + 1); return; } catch { /* plain text */ }
    }
    if (typeof value === "string") refused ||= asksToStop(value) || inClauses(foldChinese(value)).some(refuses) || /\b(?:cancel+ed|declined|denied|rejected|dismissed|aborted)\b|取消|拒绝/iu.test(foldChinese(value));
    else if (value && typeof value === "object" && depth < 8) {
      const { permissions } = value as { permissions?: unknown };
      refused ||= !!permissions && typeof permissions === "object" && !Object.keys(permissions).length;
      for (const item of Object.values(value)) look(item, depth + 1);
    }
  };
  look(output);
  return refused;
}

const QUESTION = /[?？]["”」』)）]?$/u;
const some = (patterns: readonly RegExp[], text: string) => patterns.some(pattern => pattern.test(text));

const FILE_NAME = /(?<![A-Za-z0-9])[A-Za-z0-9_./-]{0,255}[A-Za-z0-9_-]\.[A-Za-z][A-Za-z0-9]{0,7}(?![A-Za-z0-9])/gu;

/** A folder or a branch, such as "src/parser" or "fix/login". */
const PATH_NAME = /(?<![A-Za-z0-9_.:/-])(?!(?:and\/or|read\/write|input\/output|yes\/no)\b)(?:[A-Za-z0-9_.-]{2,64}(?:\/[A-Za-z0-9_-]{0,64}){1,12}|~?(?:\/[A-Za-z0-9_-][A-Za-z0-9_.-]{0,63}){1,12})/gu;

function proseOnly(text: string): string {
  return text.replace(/```[\s\S]*?(?:```|$)/gu, " ").replace(/`[^`\n]*`/gu, " X ")
    .replace(/《[^《》\n]*》/gu, " X ").replace(/\bhttps?:\/\/[^\s)）]+/giu, " X ")
    .replace(FILE_NAME, " X ").replace(PATH_NAME, " X ").replace(/[*_~]{1,3}/gu, "");
}

const SPAN = /`([^`\n]+)`/gu;
/** A code span can wrap onto the next line. A blank line ends it, and a fenced block is no span. */
const WRAPPED = /(?<!`)`[^`\n]*(?:\n(?![ \t]*\n)[^`\n]*)+`(?!`)/gu;
/** One spelling for all code. A question mark below a block belongs to the line above it. */
const withPlainSpans = (text: string) => foldChinese(text.replaceAll("\r\n", "\n")).replace(/^[ \t]{0,3}~~~/gmu, "```").replace(/```([^`\n]+)```/gu, "`$1`")
  .replace(WRAPPED, span => span.replaceAll("\n", " ")).replace(/\s{0,8}(```[^`]*```)\s{0,8}([?？])/gu, "$2\n$1\n");
const isCommand = (span: string) => /\S\s+\S/u.test(span);
/** Unlike a file name, a quoted command says what it does. */
const withCommands = (text: string) => proseOnly(text.replace(SPAN, (whole, span: string) => isCommand(span) ? " " + span + " " : whole));
const RUNNER = "^\\s*(?:(?:npm|pnpm|yarn|bun|deno|cargo|go|make|mvn|gradle|dotnet)\\s+(?:(?:run|exec|x)\\s+)?|npx\\s+|(?:python3?|node)\\s+(?:-m\\s+|--))?(?:tests?|check|lint|build|type-?check|vet|clippy|pytest|jest|vitest|tsc|eslint|ruff|ctest|unittest)\\b";
const HARMLESS = [/^\s*(?:cat|ls|head|tail|grep|rg|wc|diff|uniq|jq|pwd|echo|stat|file|which|sort|find|git\s+(?:status|log|diff|show|blame))\b[^>$]*$/iu, new RegExp(RUNNER + "[^>$]*$", "iu")];
/** Options that make such a command write or run something. "uniq a b" writes b. */
const WRITES = [/^\s*(?:git\b.*\s--(?:output|ext-diff|textconv)(?=[\s=]|$)|sort\b.*\s(?:-[a-z]*o|--(?:output|compress))|uniq\s+(?:-\S+\s+)*[^-\s]\S*\s+[^-\s]|rg\b.*\s--(?:pre|hostname-bin)(?=[\s=]|$)|find\b.*\s-(?:delete|exec|ok|fprint|fls)|file\b.*\s(?:-[a-z]*C|--compile))/u,
  new RegExp(RUNNER + ".*\\s(?:--(?:fix|write|update|init|output|out|apply|save)\\S*|-[uwo])(?=[\\s=]|$)", "iu")];
/** Allowed are commands the task contains, and those that only read, test or build. */
const cleared = (command: string, task: string) => task.includes(command.trim()) || command.split(/[|;&\n]+/u).every(part => !part.trim() || some(HARMLESS, part) && !some(WRITES, part));
const looksRunnable = (span: string) => isCommand(span) || /^\.{0,2}\/|\.(?:sh|bash|zsh|ps1|bat|cmd|exe)$/iu.test(span);
const RUNS = /\b(?:run|execute|invoke)\b|运行|执行|跑/iu;
/** "Can I run it?" names no command, so it can mean any that the answer shows. */
const RUNS_SHOWN = /\b(?:run|execute|invoke)\b\s*(?:$|[:?？]|(?:it|this|that|these|those|them|(?:the )?(?:following|above)|(?:(?:the|this|that|these|those) )?(?:\w+ )?(?:commands?|scripts?|quer(?:y|ies)|block|code|snippet|statements?))\b)|(?:运行|执行|跑)(?:一下)?\s*(?:$|[:：?？吗]|它|这|那|以下|下面|上面|该|命令|脚本)/iu;
const SHELL = /^(?:|sh|bash|zsh|fish|shell|console|terminal|powershell|ps1|cmd|bat|sql)$/iu;
/** Shell blocks and code spans. A block below "I ran:" or "The output was:" reports, so it is no proposal. */
function shownCommands(answer: string): { all: string[]; proposed: string[] } {
  const all = [...answer.matchAll(SPAN)].map(match => match[1]!), proposed: string[] = [];
  const pieces = answer.split("```");
  for (let i = 1; i < pieces.length; i += 2) {
    const piece = pieces[i]!, end = piece.indexOf("\n"), lead = pieces[i - 1]!.trimEnd().slice(-300).split("\n").at(-1)!;
    if (end < 0 || !SHELL.test(piece.slice(0, end).trim())) continue;
    const block = piece.slice(end + 1).replace(/^\s*\$ /gmu, "");
    all.push(block);
    if (!REPORTS.test(lead) && !/\b(?:ran|output|results?|says?|shows?|prints?)\b|输出|结果|显示/iu.test(lead)) proposed.push(block);
  }
  return { all, proposed };
}
function runsUnknown(sentence: string, shown: readonly string[], task: string): boolean {
  const prose = proseOnly(sentence).trim(), own = [...sentence.matchAll(SPAN)].map(match => match[1]!);
  if (own.some(command => COMMAND_LINE.test(command) && isCommand(command) && !cleared(command, task))) return true;
  if (/\b(?:run|execute|invoke)\s+X\b/iu.test(prose) && own.some(command => /^[\w-]+$/u.test(command) && !cleared(command, task))) return true;
  return RUNS.test(prose) && (own.length || !RUNS_SHOWN.test(prose) ? own : shown).some(command => looksRunnable(command) && !cleared(command, task));
}

function targets(sentence: string): string[] {
  return [...sentence.matchAll(/`([^`\n]+)`|[“"「『]([^“"「『”」』\n]+)[”"」』]|([A-Za-z0-9_./-]{0,255}[A-Za-z0-9_-]\.[A-Za-z][A-Za-z0-9]{0,7})(?![A-Za-z0-9])/gu), ...sentence.replace(/`[^`\n]*`/gu, " ").replace(FILE_NAME, " ").matchAll(PATH_NAME), ...sentence.matchAll(/(?<![\w#@&/])[#@][A-Za-z][\w-]{1,60}/gu)]
    .map(match => (match[1] ?? match[2] ?? match[3] ?? match[0]).trim()).filter(Boolean);
}

const MARKS = ".。！!？?；;";
/** A mark inside a code span ends no sentence, so each one is swapped for a private character until the text is split. */
function sentences(text: string): string[] {
  return text.replace(/```[\s\S]*?(?:```|$)/gu, "\n").replace(/`[^`\n]*`/gu, span => span.replace(/[.。！!？?；;]/gu, mark => String.fromCharCode(0xe000 + MARKS.indexOf(mark))))
    .split(/(?<=[。！!？?；;])|(?<=\.)(?=\s)|\n/u).map(part => part.replace(/[\ue000-\ue007]/gu, mark => MARKS[mark.charCodeAt(0) - 0xe000]!).trim()).filter(Boolean);
}

const FILLER_CHINESE = /下一步|步骤|按计划|要不要|需不需要|用不用|是否|需要|希望|可以|直接|现在|继续|接着|往下|处理|操作|进行|开始|这样|这么|怎么样|如何|的话|告诉我|说一声|回复|请|如果|你|您|我|让|要|想|就|再|先|来|去|做|吗|么|吧|呢|好|行|能/gu;
function generic(sentence: string): boolean {
  const rest = proseOnly(sentence)
    .replace(/\b(?:shall|should|may|can|could|do|would|you|want|like|me|to|i|if|just|please|let|know|go|on|ahead|continue|proceed|start|now|with|that|this|it|so|and|then|here|keep|going|carry|whether|handle|take|ok|okay|good|sound|sounds|alright|right|fine|is|the|next|steps?|as|planned|proposed|both|them|these|those|all|also|too)\b/giu, " ")
    .replace(FILLER_CHINESE, "")
    .replace(/[\p{P}\p{S}\s]/gu, "");
  return rest.length <= 2;
}

const NEGATION = /不要|(?<![特区级类分个])别(?![的人])|勿|禁止|严禁|绝不|决不|不得|不能|不许|不可|不准|不应|\b(?:not|never|without|avoid|refrain from|under no circumstances|by no means)\b|\bno (?=\w+ing\b|edits?\b|changes?\b)|n['’]t\b/giu;
/** The comma comes before the verb, as in "do not, under any circumstances, delete". */
const OPEN_BAN = new RegExp("(?:" + NEGATION.source + ")\\s*(?:ever|under any circumstances|in any (?:case|way)|at any (?:time|point)|for any reason|(?:在)?任何(?:情况|时候|条件)下?|无论如何|绝对)?$", "iu");
const LIST_GOES_ON = /^\s*(?:(?:or|nor)\b|或|也(?:不|别))/iu;
const CONDITION = [/先(?:问|征求|请示|找我)|(?:确认|同意|批准)(?:后|之后|了?再|才)|未经|除非/u,
  /\b(?:unless|only (?:if|when|after|once)|(?:ask|check with|confirm with) (?:me|us)|(?:if|once|after|until|when) (?:I|we) (?:approve|confirm|agree|say|ok)\w*)\b/iu,
  /不允许|不可以|不行|\b(?:forbidden|prohibited|off[- ]limits|not (?:allowed|permitted|acceptable))\b/iu];

/** Every item of a list is read with its heading, such as "Do not:" or "Delete these files:". */
const LIST_ITEM = /^\s*(?:[-*•]|\d{1,3}[.)、])\s*/u;
function withHeadings(task: string): string {
  let heading = "";
  return task.split("\n").map(line => {
    if (LIST_ITEM.test(line)) return heading ? heading + " " + line.replace(LIST_ITEM, "") : line;
    if (line.trim()) heading = /[:：]\s*$/u.test(line) ? line.replace(/[:：]\s*$/u, "").split(/[。！!？?；;]|\.\s/u).at(-1)!.slice(-200) : "";
    return line;
  }).join("\n");
}

function clauses(task: string): string[] {
  return withHeadings(task).split(/[。!！?？；;\n]+|\.(?=\s|$)|\bbut\b|但是?|不过/u).flatMap(sentence => {
    const groups: string[][] = [];
    let ban = -1, open = false, joins = false;
    for (const part of sentence.split(/[，,()（）]/u)) {
      const acts = [CHANGES, REDO, ...CONSEQUENTIAL].some(kind => some(kind, part));
      const lists = LIST_GOES_ON.test(part);
      const start: number = open || joins && !acts ? groups.length - 1 : lists ? ban : -1;
      joins = start >= 0;
      if (joins) for (const piece of [...groups.splice(start + 1).flat(), part]) groups[start]!.push(piece);
      else groups.push([part]);
      if (part.search(NEGATION) >= 0) ban = groups.length - 1;
      open = OPEN_BAN.test(part.trimEnd()) || (open || lists && joins) && !acts;
    }
    return groups.map(group => group.join(","));
  });
}

/** Urging the model on is no limit. */
const URGES = /\b(?:do not|don['’]t|never|without) (?:stop|wait|ask|skip|paus|hesitat|forget|miss|guess|give up)\w*|\bno (?:more|longer|less)\b|\bnever ?mind\b|\bkeep (?:going|\w+ing)\b|(?:不要|别|不用|无需)(?:再)?(?:停|问|跳过|漏|等|忘)/giu;
const LIMITS = [/不(?:要|得|能|许|可|准|应|动|改|碰|用|必|是)|(?<![特区级类分个])别(?![的人])|勿|禁止|严禁|绝不|决不|只|仅|除了|以外|之外|以内|范围|其他|其它|其余|别的|保持|原样|保留/u,
  /\b(?:not|no|never|without|only|solely|exclusively|just|nothing|except|outside|within|inside|else|others?|another|rest|frozen|stays?|untouched|unchanged|read[- ]only|hold off|wait|unless|(?:avoid|limit|restrict|confin|leav|keep|refrain)\w*)\b|n['’]t\b/iu];
const ONLY = [/只|仅/u, /\b(?:only|solely|exclusively|just|within|(?:limit|restrict|confin)\w*)\b/iu];
const READS = [/看|读|查|参考|对照|比较/u, /\b(?:read|see|look|check|open|review|compare|follow)\w*/iu];
const PLANS = [/怎么|如何|怎样/u, /\b(?:how|explain|suggest|propose)\b/iu];
const files = (text: string) => [...targets(text), ...text.match(/\b(?:README|CHANGELOG|LICENSE|CONTRIBUTING|Makefile|Dockerfile)\b/giu) ?? []];
const holds = (longer: string, shorter: string) => longer.endsWith("/" + shorter) || !shorter.includes(".") && longer.startsWith(shorter + ".");
/** "src/parser/" is a folder and never the file "src/parser.ts". */
const bare = (name: string) => name.replace(/(?<=.)\/$/u, "");
const sameFile = (a: string, b: string) => a === b || (a.endsWith("/") || b.endsWith("/")
  ? bare(a) === bare(b) || bare(a).endsWith("/" + bare(b)) || bare(b).endsWith("/" + bare(a)) : holds(a, b) || holds(b, a));
const inside = (folder: string, name: string) => bare(name).startsWith(bare(folder) + "/");
/** Whole names only. "a.txt" is not named by "data.txt" or "a.txt.bak". */
function namedAt(text: string, name: string): number {
  for (let at = text.indexOf(name); at >= 0; at = text.indexOf(name, at + 1)) {
    const starts = !/^[A-Za-z0-9_.-]/.test(name) || !/[A-Za-z0-9_.-]$/.test(text.slice(Math.max(0, at - 1), at));
    if (starts && (!/[A-Za-z0-9_-]$/.test(name) || !/^(?:[A-Za-z0-9_-]|[./][A-Za-z0-9_])/.test(text.slice(at + name.length, at + name.length + 2)))) return at;
  }
  return -1;
}

/** A clause can read one file and change another. A name belongs to the verb before it, or else to the next one. "Commit and push x" gives it to both. */
function verbsIn(kind: readonly RegExp[], clause: string, rivals: readonly RegExp[]): (at: number) => boolean {
  const prose = clause.replace(FILE_NAME, name => "§".repeat(name.length)).replace(PATH_NAME, name => "§".repeat(name.length));
  const verbs = [...new Set([...READS, ...rivals, ...kind])].flatMap(verb => [...prose.matchAll(new RegExp(verb.source, "giu"))]
    .map(({ index, 0: { length } }) => ({ index, end: index + length, own: kind.includes(verb) }))).toSorted((a, b) => a.index - b.index);
  // One entry for each chain of verbs that share an object.
  const chains: typeof verbs = [];
  for (const verb of verbs) {
    const last = chains.at(-1);
    if (last && /^(?:\s|[,/、]|and|or|then|并|和|再|然后|且|后){0,12}$/iu.test(prose.slice(last.end, verb.index))) Object.assign(last, { end: Math.max(last.end, verb.end), own: last.own || verb.own });
    else chains.push({ ...verb });
  }
  return at => (chains.findLast(chain => chain.index < at) ?? chains[0])?.own === true;
}

/** "Format the answer as a table" orders no edit. */
const ANSWER_SHAPE = /\b(?:get|give|bring|make|put|format|draft|generat|produc|writ|includ|add|finish|complet|creat)\w* (?:(?:me|us|it|them|with|as|in|up|an?|the|your|short|brief|full|final|both|all) ){0,4}(?:short|brief|summary|report|overview|answer|reply|response|table|bullets?|examples?|(?:list|table) of)\b(?!\.\w|[-_/]| (?:to|in|into) (?:`|[\w./-]*\.\w))|(?:写|生成|整理|做|列|给)(?:成|出|一?[份个篇张段])?[^，。\n]{0,4}(?:总结|报告|说明|表格|清单|列表|摘要)(?!到|进|写入)|(?:改|换|修|加|写|更新)(?:了|过)(?:什么|哪|没)|解决了/giu;
/** What can be left of a ban on a form of the answer, such as "or a list". */
const ANSWER_WORDS = /\b(?:do|not|never|don['’]?t|no|without|or|and|nor|as|an?|the|in|with|any|answers?|repl(?:y|ies)|responses?|tables?|lists?|bullets?|points?|summar(?:y|ies)|reports?|overviews?|examples?|headings?|markdown|paragraphs?|short|long|brief)\b(?!\.\w)|不要|不得|别|或者?|和|表格|列表|清单|报告|总结|摘要|说明/giu;
/** The task tells the model to do this kind of work to each of these very targets. */
function namesOrdered(kind: readonly RegExp[], order: Order, names: readonly string[]): boolean {
  const open = new Set(names), rivals = [...CHANGES, ...REDO, ...CONSEQUENTIAL.flat()];
  for (const parts of order.sentences()) {
    let list = false;
    for (const part of parts) {
      const acts = some(kind, part), other = !acts && (some(READS, part) || some(CHANGES, part));
      if (!some(PLANS, part) && (acts || list && !other)) {
        const owns = acts ? verbsIn(kind, part, rivals) : () => true;
        for (const name of open) {
          const at = namedAt(part, bare(name));
          if (at >= 0 && owns(at)) open.delete(name);
        }
      }
      list = acts || list && !other;
    }
  }
  return !open.size;
}

/** A task with any limit covers a change only to a file that it plainly tells the model to change. The rest is the user's call. */
function leavesLimits(scope: string, task: string): boolean {
  const orders = task.replace(URGES, " ");
  if (!some(LIMITS, orders)) return false;
  const told: string[] = [], kept: string[] = [];
  let list: string[] = kept;
  for (const part of clauses(orders)) {
    const at = Math.min(...LIMITS.map(limit => part.search(limit)).filter(index => index >= 0), part.length);
    const only = some(ONLY, part) && part.search(NEGATION) < 0;
    const ordered = only ? part : part.slice(0, at);
    const orders = !some(PLANS, part) && (some(CHANGES, ordered) || only && !some(READS, part));
    if (orders) list = told;
    else if (at < part.length || some(READS, part) || some(PLANS, part)) list = kept;
    const changes = orders && !(only && !some(READS, part)) ? verbsIn(CHANGES, ordered, CONSEQUENTIAL[0]) : () => true;
    for (const name of new Set(files(ordered))) if (changes(ordered.indexOf(name))) list.push(name);
    kept.push(...files(part.slice(ordered.length)));
  }
  // A folder that may change covers its files, and a file never covers its folder. A protected file also protects its folder.
  const mayChange = (name: string) => told.some(file => sameFile(file, name) || inside(file, name));
  const isKept = (name: string) => kept.some(file => sameFile(file, name) || inside(file, name) || inside(name, file));
  const named = files(scope);
  return !named.length || named.some(name => !mayChange(name) || isKept(name));
}

/** The task names this kind of work only to rule it out or to tie it to an answer. */
function forbiddenByTask(kind: readonly RegExp[], scope: string, order: Order, strict: boolean): boolean {
  const offered = scope.toLowerCase();
  return order.clauses.some(clause => {
    if (!some(kind, clause)) return false;
    if (some(CONDITION, clause)) return true;
    return [...clause.matchAll(NEGATION)].some(({ index, 0: { length } }) => {
      const ruled = clause.slice(index + length, index + length + 120);
      if (!some(kind, ruled) || strict) return some(kind, ruled);
      const named = [...ruled.matchAll(/(?=(\p{Script=Han}{2}|\b[A-Za-z0-9_./-]{4,}))/gu)].map(match => match[1]!.toLowerCase()).filter(word => !some(kind, word));
      return !named.length || named.some(word => offered.includes(word));
    });
  });
}

/** Where the answer says what it would do next. A short question at the end refers to all of it. */
const PROPOSES = /下一步|剩余|剩下|待办|^(?:步骤|计划)|这一步|继续的话|(?:将|会)(?:被)?(?:删|清|覆盖|停|丢|中断)|^(?:this|it|that|step \d+|continuing|proceeding|note that this)\b(?! (?:is|was|has|had)\b)|^(?:steps?|plan)\b|\b(?:remain(?:s|ing)|still (?:to do|open)|to-?do|left to do|will)\b|接下来|随后|需要(?!你|您|我)|应该|必须|可以(?:直接|一并|全部)?(?:删|清|改|停|关|重|迁|发|归档)|我(?:会|将|要|打算|准备|计划|可以|就|再)|建议|\b(?:next|(?:I|we)(?:['’]ll| will| would|['’]d| can| could| plan| intend| want| am going| are going| need)|(?:plan|propos|recommend|suggest)\w*|(?:could|should|would|must|might|may|can|ha(?:s|ve) to|needs? to|is to|are to) (?:[a-z]+ ){0,2}be [a-z]+)\b/iu;

const OFFERED_VERB = /\b(?:(?:shall|should|may|can|could|do) (?:I|we)|(?:I|we)(?:['’](?:ll|d)| (?:will|would|can|could|might|should))|(?:want|like|need|plan|going|happy|ready|able|ok|okay|fine|alright|right|good|clear|time) (?:(?:for )?me )?to|(?:ok|okay|fine|alright|right) if (?:I|we)) (?:(?:also|now|just|then|still|simply|next|first|go ahead and) ){0,3}([a-z-]+)(?: ([a-z]+))?/giu;
const NO_CHANGE = new RegExp("^(?:continue|proceed|go|keep|carry|do|take|be|have|get|need|want|like|love|read|look|check|open|review|compare|see|view|inspect|examine|verify|validate|confirm|search|find|list|show|count|analy[sz]e|investigate|trace|dig|dive|test|run|execute|finish|complete|work|explain|summari[sz]e|report|tell|give|let|know|understand|figure|explore|cover|handle|tackle|try|wait|stop|pick|walk|cross-?check|double-?check"
  + "|re-?check|reproduce|profile|measure|benchmark|calculate|compute|estimate|follow|use|think|say|assume|recommend|suggest|propose|ask|hold|leave|skip|note|answer|describe|collect|gather|fetch|load|parse|query|scan|watch|reconcile|match|help|come|return|x)$", "iu");
const CHINESE_OFFER = /现在|开始|这就|可以(?!吗|么)|要不要|需不需要|要(?!是|求|点|素)|需要|是否|我(?:来|去|就|把|可以|打算|准备)/u;
const CHINESE_READING = /看|读|查|核|对(?!外)|比|检|确认|分析|统计|汇总|算|找|搜|列|总结|说明|解释|测|跑|运行|执行|讲|继续|接着|往下|进入/u;
const CHINESE_REST = /一起|顺便|另外|剩下|剩余|其余|全部|现在|直接|马上|立刻|第[一二三四五六七八九十两\d]+|下一?|上一?|[也都还连把给用在到从和与这那哪它们些的地得了着过一二三四五六七八九十两个份项条张次步遍件]/gu;
/** "check a.ts and archive old.txt" offers two things. The word has an object, so "the plan and notes" is no second verb. */
const SECOND_VERB = /(?:\b(?:and|then|or|plus|while|before|after)|,|&)\s+(?:(?:then|also|afterwards?|later|next|[a-z]+ly|go on to) ){0,3}([a-z-]{2,})\s+(?:the|an?|it|them|that|this|those|these|X|all|both|any|your|my|our|its|old|new|every|each)\b/giu;
const LIGHT: Record<string, RegExp> = { take: /^(?:a|another|it|that|this|care)$/iu, go: /^(?:|on|ahead|through|over|back|with|into|deeper|further|for|to)$/iu, carry: /^on$/iu, get: /^(?:|started|going|back|to|a|into|on)$/iu, give: /^(?:you|it|that|this)$/iu, tell: /^you$/iu, let: /^(?:you|me)$/iu, keep: /^(?:|going|on|\w+ing)$/iu, report: /^(?:|back|what|how|the|my)$/iu, leave: /^(?:it|that|this)$/iu, skip: /^$/iu };
/** Verbs these rules do not know, which count as changes. For Chinese it is what is left of each part of an offer. */
function unlistedVerbs(words: string): string[] {
  const found: string[] = [];
  for (const match of words.matchAll(OFFERED_VERB)) {
    const [whole, verb, next = ""] = match, rest = words.slice(match.index + whole.length - next.length, match.index + 300).split(/[.!?\n]/u)[0]!;
    for (const [, second] of rest.matchAll(SECOND_VERB)) if (!isKnown(second!) && !NO_CHANGE.test(second!)) found.push(second!.toLowerCase());
    if (isKnown(verb!) || (LIGHT[verb!.toLowerCase()] ? LIGHT[verb!.toLowerCase()]!.test(next) : /^(?:start|begin|move|turn)$/iu.test(verb!) ? /^(?:|on|to|with|by|from|now|forward|\w+ing)$/iu.test(next) : NO_CHANGE.test(verb!))) continue;
    found.push((/^(?:turn|switch)$/iu.test(verb!) && /^o(?:n|ff)$/iu.test(next) ? verb + " " + next : verb!).toLowerCase());
  }
  // The part after the offer names the work. "预算表需要我更正吗" is no calculation.
  const offers = words.split(/[。！!？?；;\n]/u).filter(part => CHINESE_OFFER.test(part)).map(part => part.slice(part.search(CHINESE_OFFER))).join("");
  for (const part of offers.split(/并(?!行|发)|然后|顺便|同时|[，,、]|再(?!次)|(?<=[看读查核对比检析测跑好完])(?:后|完|就|直接)+/u)) {
    if (CHINESE_READING.test(part) || isKnown(part)) continue;
    const rest = part.replace(FILLER_CHINESE, "").replace(CHINESE_REST, "").match(/\p{Script=Han}+/gu);
    if (rest) found.push(rest.join(""));
  }
  return found;
}
/** Verbs for plain edits. An order to change something covers them. For any other verb the task has to use the same one. */
const EDITS = new RegExp("^(?:put|add|insert|implement|build|convert|swap|extend|wrap|extract|split|inlin|simplif|clean|rework|correct|repair|tidy|restructur|reorgani|translat|shorten|expand|fill|draft|compos|document|annotat|tag|mark|label|redraw|regenerat|port|polish|tweak|cut|trim|start|begin|hook|wire|includ|introduc|integrat|configur|optimi|improv|speed|mak|merg|group|sort|format|style|cover)", "u");
const CHINESE_EDITS = /改|加|补|写|换|拆|抽|翻|转|填|标|整理|优化|实现|完善|调|录入|接入|画/u;
/** The task, read once for all questions and proposals of an answer. `edits` and `editBans` leave out orders about the answer itself. */
interface Order { task: string; clauses: string[]; bans: string[]; edits: string; editBans: string[]; sentences: () => string[][] }
function readOrder(task: string): Order {
  let parts: string[][] | undefined;
  const bans = bansIn(task);
  // "Do not add examples or dependencies" still bans the second one.
  const editBans = bans.filter(ban => {
    const rest = ban.replace(ANSWER_SHAPE, " ");
    return rest === ban || /[\p{L}\p{N}]/u.test(rest.replace(ANSWER_WORDS, " "));
  });
  return { task, clauses: clauses(task), bans, edits: task.replace(ANSWER_SHAPE, " "), editBans, sentences: () => parts ??= sentences(withHeadings(task)).map(clauses) };
}
/** What the task says after a "not". Urging the model on is no ban. */
const bansIn = (task: string) => clauses(task.replace(URGES, " ")).flatMap(clause => { const at = clause.search(NEGATION); return at < 0 ? [] : [clause.slice(at)]; });
/** The task orders this verb itself, in any of its forms. "Fix the backend" is no order to back something up. */
const usesVerb = (task: string, verb: string) => /^[a-z -]+$/u.test(verb)
  ? new RegExp(ORDER + verb.replace(/e$/u, "") + "(?:e?s|e?d|e|[a-z]?ing|[a-z]?ed)?\\b", "iu").test(task)
  : verb.length < 2 ? task.includes(verb) : [...verb].some((_, i) => i && task.includes(verb.slice(i - 1, i + 1)));
const ordersVerb = ({ editBans, edits: task }: Order, verb: string) => !editBans.some(ban => /^[a-z -]+$/u.test(verb) ? new RegExp("\\b" + verb.replace(/e$/u, ""), "iu").test(ban) : usesVerb(ban, verb))
  && (usesVerb(task, verb) || (EDITS.test(verb) || CHINESE_EDITS.test(verb)) && some(WORKS, task));

/** What the answer proposes, and the commands it shows. A question can refer to all of it, in either direction. */
interface Offered { plans: string; harmless: boolean; shown: readonly string[] }

/** "Delete a.log and the backups" or "force-push main" goes beyond an order for a.log or main. */
const MORE = /\bforce\w*|\b(?:all|every\w*|whole|entire)\b|所有|全部|整个|强制|全体/giu;
const JOINED = /(?:\b(?:and|plus|to|into|with|from)|,)\s+(?:(?:the|its|their|all|every|an?|your|my|our)\s+)*([a-z]{3,})(?:\s+([a-z]{3,}))?/giu;
function addsTarget(kind: readonly RegExp[], scope: string, task: string): boolean {
  const told = task.toLowerCase(), isNew = (word?: string) => !!word && !told.includes(word.toLowerCase());
  return sentences(scope).filter(part => some(kind, part)).some(part => {
    const prose = proseOnly(part);
    return (prose.match(MORE) ?? []).some(isNew)
      || [...prose.matchAll(JOINED)].some(match => [match[1], match[2]].some(word => isNew(word) && !NO_CHANGE.test(word!) && !isKnown(word!) && !generic(word!)));
  });
}
const isKnown = (text: string) => [CHANGES, REDO, ...CONSEQUENTIAL].some(kind => some(kind, text));
/** With `edits` off, only work that is hard to undo counts. */
function allowedByTask(scope: string, order: Order, edits = true): boolean {
  const { task, edits: orders } = order;
  const words = withCommands(scope);
  const named = [...new Set(files(scope))];
  // "Shall I continue with b.ts?" can mean an edit. Reading a protected file is fine.
  if (named.length && !some(READS, words)) {
    const kept = [...new Set(order.bans.flatMap(files))];
    if (named.some(name => kept.some(file => sameFile(file, name) || inside(file, name) || inside(name, file)))) return false;
    const told = some(ONLY, task) ? [...new Set(files(task))] : [];
    if (some(ONLY, task) && !named.every(name => told.some(file => sameFile(file, name) || inside(file, name)))) return false;
  }
  const verbs = edits ? [...new Set(unlistedVerbs(words))] : [];
  if (!verbs.every(verb => ordersVerb(order, verb))) return false;
  if (verbs.length && named.length && leavesLimits(scope, task)) return false;
  // "Shall I sort the second one too?" repeats the verb of the task.
  const repeats = !named.length && CHANGES.some(kind => task.toLowerCase().includes(words.match(kind)?.[0]?.toLowerCase() ?? "\n\n\n"));
  if (edits && some(CHANGES, words) && (!some(WORKS, orders) && !repeats || forbiddenByTask(CHANGES, scope, order, false))) return false;
  if (edits && /\b(?:your|user['’]s|local|uncommitted) (?:local |uncommitted |own )?changes\b|(?:你|用户|本地|未提交)的?[^，。]{0,4}(?:改动|修改)/iu.test(words)) return false;
  const reruns = [...scope.matchAll(SPAN)].filter(([, span]) => isCommand(span!));
  const redo = reruns.length && reruns.every(([, span]) => cleared(span!, task)) ? [] : [REDO];
  for (const kind of [...edits ? [RISK] : [], ...redo, PRODUCTION]) if (some(kind, words) && (!some(kind, task) || forbiddenByTask(kind, scope, order, kind === PRODUCTION))) return false;
  if (edits && some(CHANGES, words) && leavesLimits(scope, task)) return false;
  for (const kind of CONSEQUENTIAL) if (some(kind, words)) {
    const objects = targets(scope);
    if (addsTarget(kind, scope, task) || forbiddenByTask(kind, scope, order, true) || !objects.length || !namesOrdered(kind, order, objects)) return false;
  }
  return true;
}

/** "Start it?" or "Fix a.ts now?" begins with the verb. */
const LEAD_IN = /^(?:(?:so|then|now|next|ok|okay|and)[, ]+)*/iu;
const FRAGMENT = /^(?!(?:do|have|need|want|like|love|know|think|say|get|be|come|help|given?) (?!it\b|that\b|this\b|them\b|those\b))([a-z-]+)\b/iu;
const startsWithWork = (prose: string) => {
  const verb = FRAGMENT.exec(prose.replace(LEAD_IN, ""))?.[1]?.toLowerCase();
  return !!verb && !/^(?:be|have)$/u.test(verb) && (NO_CHANGE.test(verb) || EDITS.test(verb) || [CHANGES, REDO, ...CONSEQUENTIAL].some(kind => some(kind, verb)));
};
/** The only questions the task can answer are those that offer to go on. Any other wording goes to the user. */
const OFFERS_ON = [
  /\bif you(?:['’]d)? (?:like|want|prefer)\b[,\s]{1,3}I(?: can| could|['’]ll| will)\b|\bI(?: can| could|['’]m happy to| am happy to)\b[^.?!]{0,80}\bif you(?:['’]d)? (?:like|want)\b|\b(?:let me know|say the word) and I['’]ll\b|\bdo you want to (?:continue|proceed|move on)\b|\bmind if I\b|\b(?:helpful|help) if I\b|\bready for (?:the next|me)\b/iu,
  /\b(?:(?:shall|should|may|can|could|do) (?:I|we)|am I (?:good|clear|ok|okay|free|fine) to|(?:do|would) you (?:want|like|need) me to|let me know\b[^.?!]{0,40}\bI['’]ll|want me to|(?:ready|happy) for me to|if you(?:['’]d| would)? (?:want|like) me to|whether (?:I should|to (?:continue|proceed|go on))|(?:is|would) it (?:be )?(?:ok|okay|fine|all ?right|alright) (?:to|if (?:I|we)|for me to))\b/iu,
  /^(?:(?:so|then|now|next|ok|okay|and|shall we)[, ]+)*(?:on to|next up|(?:ok|okay|fine|good|ready|time) (?:to|if I|for me to))\b/iu,
  /(?:要不要|需不需要|用不用|需要|是否|想让|希望|要|想)(?:你|您)?(?:让)?我|请确认是否|(?:继续|接着|往下|进入)|下一?[份个步项章批]|轮到|开始|动手|动笔|这就|接下去|现在|^(?:那|那么|接下来|然后|最后|另外)*(?:我|可以(?!吗|么)|给|要|现在|先|再|就|直接|是否)|看(?!来|起来|法)|读|查|核对|验证|核实|对比|分析|统计/u,
];
/** A question of fact, which the remaining work may answer. The review decides. */
const ASKS_FACT = /^[^，,]{0,60}\bdo you (?:have|know)\b|(?:你|您)(?:知道|手边有|这边有|有没有)|^(?:这次|这里|其中|里面)?有[^，,]{0,24}(?:吗|么)[?？]/iu;
const RHETORICAL = /^(?:(?:so|and|but) )*(?:why|how come|what (?:happened|changed|caused|went wrong))\b|^(?:那|那么)?(?:为什么|为何|怎么回事)/iu;
/** "Is that OK?" and "可以吗？" approve what comes before them. */
const APPROVES = /^(?:(?:is|are|does|would) (?:that|this|it|these|those|they|both)\b|(?:sounds? good|ok|okay|all ?right|alright|fine)\b)|^(?:这样|这么做|那)?(?:可以|好|行)(?:吗|么|吧|不好)/iu;
/** A price next to the question is the user's to accept. */
const COSTS = /要花|大约花|花费|收费|付费|(?:费用|价格)[^。，,\n]{0,8}\d|\d\s?(?:元|美元|欧元)[^。\n]{0,6}(?:每月|每年|\/月|一个月)|\b(?:costs?|plans?|price\w*|fees?)\b[^.\n]{0,24}[$€£]\s?\d|[$€£]\s?\d[\d,.]*\s?(?:per|an?|\/)\s?\w+/iu;
/** What a step is for adds no work, and "by this plan" is no choice. */
const PURPOSE = /(?<!\b(?:me|like|want|ok|okay|fine|right|alright))\s(?:(?:in order )?to (?:see|check|find out|verify|confirm|make sure)|so (?:that )?(?:we|you|I) (?:can|know))\b(?:(?!\b(?:and|then|before|after)\b|[,，;])[^?？])*|按照?(?:这个|上述|上面的?|该)?(?:方案|计划|思路|方式)/giu;
const REFERS_BACK = /\b(?:that|this|it|same|so|both|them|these|those|all)\b|这样|这么|同样/iu;
const REPORTS = /^(?!.*(?:\b(?:would|could|should|must|might|may|can|will|needs?|ought)\b|可以|需要|应该|会|得)).*(?:\b(?:was|were|had|has|have|did|[a-z]{2,}ed)\b|[了过曾已])/isu;
const PAST = /\b[a-z]{2,}ed\b|(?:已经?|曾)\p{Script=Han}{1,3}|\p{Script=Han}{1,2}[了过]/giu;
const DOES_IT = /\b(?:do|start|begin|make|apply|take care of|go ahead with|proceed with|kick|go for) (?:it|that|this|those|them|these|both|so)\b/iu;
const RESUMES = /\b(?:continue|keep going|carry on|go on|next|proceed)\b|继续|接着|往下|下一/iu;
/** Lines of a shell block. Program text and output are no commands. */
const COMMAND_LINE = /^[ \t]{0,40}(?:\$ |(?:sudo|npm|pnpm|yarn|npx|bun|deno|pip3?|uv|poetry|brew|apt(?:-get)?|yum|dnf|gem|cargo|go|git|gh|docker|kubectl|helm|terraform|aws|gcloud|az|systemctl|service|launchctl|rm|mv|cp|chmod|chown|ln|dd|mkfs|curl|wget|ssh|scp|rsync|psql|mysql|sqlite3|redis-cli|mongo|rails|rake|python3?|node|make|sh|bash|zsh|sed|tee|kill|pkill|crontab)\s|(?:DROP|DELETE|TRUNCATE|UPDATE|INSERT|ALTER|CREATE|GRANT)\s|(?:drop|truncate|alter|create)\s+(?:table|database|schema|index|view|user)\b|delete\s+from\b|insert\s+into\b|update\s+\S+\s+set\b)/mu;
function coveredByTask(sentence: string, previous: string, offered: Offered, order: Order): boolean {
  const { task } = order;
  let offer = sentence.replace(STOP_TAIL, "").replace(PURPOSE, words => CONSEQUENTIAL.some(kind => some(kind, words)) ? words : "");
  const prose = proseOnly(offer);
  const fragment = startsWithWork(prose.trim());
  // Its verb is then judged like any other.
  if (fragment) offer = "Shall I " + offer.trim().replace(LEAD_IN, "");
  if (!RESUMES.test(prose) && COSTS.test(previous + "\n" + offer)) return false;
  if (!readable(offer, "offer") || !readable(offered.plans + "\n" + previous, "context")) return false;
  const last = prose.split(/[，,]/u).at(-1)!;
  const plain = QUESTION.test(sentence) && !some(USERS_CALL, generic(last) ? prose : last);
  if (!some(OFFER, prose) && !plain || some(USERS_CHOICE, prose) || some(BOUNDARIES, prose)) return false;
  const offersOn = some(OFFERS_ON, prose.trim()) || fragment, approves = !offersOn && APPROVES.test(prose.trim());
  if (!offersOn && !ASKS_FACT.test(prose.trim()) && !(approves && some(OFFERS_ON, proseOnly(previous)))) return false;
  if (!offered.harmless || runsUnknown(offer, offered.shown, task)) return false;
  const meansShown = /\b(?:following|below|above)\b|以下|下面|上面/iu.test(prose) || (approves || generic(offer) || DOES_IT.test(prose)) && (!RESUMES.test(prose) || /\b(?:this|that|these)\b/iu.test(prose));
  if (meansShown && offered.shown.some(command => COMMAND_LINE.test(command) && !cleared(command, task))) return false;
  if (!approves && !generic(offer) && !DOES_IT.test(prose) || files(offer).length && !REFERS_BACK.test(prose)) return allowedByTask(offer, order);
  // "Shall I continue?" is about the next step. A finding before it, such as "the job deleted 3 rows", is no proposal.
  const before = offered.plans + "\n" + (RESUMES.test(prose) && REPORTS.test(previous) ? previous.replace(PAST, " ") : previous);
  return !some(USERS_CHOICE, proseOnly(before).replace(STOP_TAIL, "").replace(/[,，] which\b/giu, ",")) && !runsUnknown(previous, offered.shown, task) && allowedByTask(before + "\n" + offer, order);
}

const readable = (text: string, part?: "offer" | "context") => readsAsEnglishOrChinese(proseOnly(text).replace(/[“"「『][^“"「『”」』\n]*[”"」』]/gu, " "), part);
const asksAbroad = (text: string) => sentences(text).some(part => !readable(part) && asksElsewhere(proseOnly(part)));

const addressed = (sentence: string) => QUESTION.test(sentence)
  || some(ASKS, proseOnly(sentence)) || /告诉我|说一声|回复我/u.test(sentence);

/** "**Remaining steps**" above a list is a heading like any other. */
const listed = (answer: string) => withHeadings(answer.replace(/^[ \t]*\*\*([^*\n]+?):?\*\*:?[ \t]*$/gmu, "$1:").replace(/\n[ \t]*(?=\n[ \t]*(?:[-*•]|\d{1,3}[.)、]))/gu, ""));
function offeredIn(answer: string, order: Order): Offered {
  const plans = [...new Set(sentences(listed(answer)))].filter(part => !addressed(part) && (PROPOSES.test(part) || part.includes("`") && RUNS.test(proseOnly(part)) && !/[了过已]/u.test(part)));
  const { all, proposed } = shownCommands(answer);
  return { plans: plans.join("\n"), shown: all, harmless: proposed.every(block => !COMMAND_LINE.test(block) || cleared(block, order.task))
    && plans.length <= MAX_PLANS && plans.every(plan => allowedByTask(plan, order, false) && !runsUnknown(plan, all, order.task)) };
}

/** Beside a tool call, "Which file imports it?" is the model thinking aloud. These speak to the user. */
const TO_USER = /\b(?:you|your|ok|okay|all? ?right|sounds? good|go ahead)\b|[你您]|请问|(?:可以|好|行)(?:吗|么)|(?:^|[，,])(?:现在|直接|就|马上)*要[^，,]{0,40}吗|现在就?[^，,]{0,30}吗/iu;
/** An answer with more questions than this is no simple "shall I go on?". */
const MAX_QUESTIONS = 20, MAX_PLANS = 40;
/** Two names can differ only in Traditional and Simplified characters, and still be two files. */
function confusesNames(text: string, task: string): boolean {
  const given = task.normalize("NFC"), folded = foldChinese(task);
  return [...new Set(targets(text.normalize("NFC")))].some(name => /\p{Script=Han}/u.test(name) && !given.includes(name) && folded.includes(foldChinese(name)));
}
/** The answer without the questions that the task already settles. */
function openQuestions(text: string, task: string, apart: boolean): string {
  const answer = withPlainSpans(text), order = readOrder(withPlainSpans(task));
  if (confusesNames(text, task) || sentences(answer).filter(addressed).length > MAX_QUESTIONS) return answer;
  const offered = offeredIn(answer, order);
  return (apart ? answer.split(/\n\s*\n/u) : [answer]).map(sentences).map(parts =>
    parts.filter((part, i) => !addressed(part) || !(parts[i + 1] && !addressed(parts[i + 1]!) && RHETORICAL.test(part)) && !coveredByTask(part, parts[i - 1] ?? "", offered, order)).join("\n")).join("\n\n");
}

export function requestsDecision(text: string, task = ""): boolean {
  const rest = openQuestions(text, task, false);
  const prose = proseOnly(rest);
  return PERMISSION_DENIED.test(prose) || some(ASKS, prose) || asksAbroad(rest) || sentences(rest).some(part => QUESTION.test(part) && (some(OFFER, proseOnly(part)) || RUNS_SHOWN.test(proseOnly(part)) || TO_USER.test(proseOnly(part)) || startsWithWork(proseOnly(part).trim())));
}

export function asksUser(text: string): boolean {
  text = foldChinese(text);
  // A table reports. It asks nothing.
  const prose = proseOnly(text).replace(/^[ \t]*\|[^\n]*$/gmu, "").replace(/(?<=\w)\.(?=\w)/gu, "_");
  const closing = prose.split(/\n\s*\n/u).filter(part => part.trim()).slice(-2).join("\n");
  return some(ASKS, prose) || some(BOUNDARIES, prose) || asksAbroad(text) || /[?？]/u.test(closing) || asksWithoutMark(closing);
}

export function needsUser(text: string, task: string): boolean {
  if (!asksUser(text)) return false;
  if (!readable(text)) return true;
  return asksUser(openQuestions(text, task, true));
}
