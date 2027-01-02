
const WORDS: readonly (readonly [string, string])[] = [
  ["回覆", "回复"], ["核准", "批准"], ["儲存", "保存"], ["建立", "创建"], ["取代", "替换"], ["還原", "回滚"],
  ["解除安裝", "卸载"], ["重新啟動", "重启"], ["寄送", "发送"], ["寄出", "发送"], ["寄給", "发给"], ["傳送", "发送"], ["付費", "付款"],
  ["登入", "登录"], ["金鑰", "密钥"], ["憑證", "凭据"], ["權杖", "令牌"], ["檔案", "文件"], ["資料庫", "数据库"], ["伺服器", "服务器"],
  ["匯入", "导入"], ["匯出", "导出"], ["設定", "设置"], ["套用", "应用"], ["重新開機", "重启"], ["佈署", "部署"], ["指令", "命令"], ["甚麼", "什么"], ["妳", "你"], ["呼叫", "调用"],
];
const PAIRS = "丟丢個个為为麼么買买產产僅仅從从倉仓們们會会傳传傾倾兒儿關关內内寫写決决況况幾几憑凭創创刪删別别辦办務务動动區区單单歷历發发後后"
  + "嗎吗啓启啟启員员聲声處处復复夠够實实審审對对導导將将盡尽幫帮乾干幹干並并併并庫库應应開开異异棄弃錄录徵征態态戶户執执報报擇择換换據据數数斷断"
  + "無无時时暫暂權权條条來来構构標标樣样檢检毀毁畢毕匯汇沒没測测滾滚煩烦狀状環环現现蓋盖著着碼码確确種种線线終终經经結结給给絕绝繼继續续網网聯联"
  + "腳脚獲获慮虑補补裝装覺觉計计訂订認认讓让記记許许訪访證证訴诉試试話话詢询該该誤误說说請请讀读調调謝谢敗败貨货購购費费載载輸输邊边遷迁過过運运"
  + "還还這这進进選选郵邮釋释針针鑰钥錢钱鏈链銷销錯错閉闭問问間间閱阅險险隨随頁页項项須须預预額额風风驗验佈布裡里裏里準准變变設设誌志"
  + "嚴严範范圍围點点類类論论參参歸归檔档備备議议與与機机級级轉转總总兩两優优註注冊册賬账帳账價价儘尽爲为麽么綫线産产説说閲阅録录複复箇个絶绝証证彆别觸触繫系係系彙汇瞭了隻只燬毁関关";
const FOLD = new Map<string, string>();
for (let i = 0; i < PAIRS.length; i += 2) FOLD.set(PAIRS[i]!, PAIRS[i + 1]!);
const TRADITIONAL = new RegExp("[" + [...FOLD.keys()].join("") + "]", "gu");

const count = (text: string, pattern: RegExp): number => text.match(pattern)?.length ?? 0;
function readsAsJapaneseOrKorean(text: string): boolean {
  const own = count(text, /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu);
  return own * 5 > own + count(text, /\p{Script=Han}/gu);
}

export function foldChinese(text: string): string {
  text = text.normalize("NFC");
  if (!/\p{Script=Han}/u.test(text) || readsAsJapaneseOrKorean(text)) return text;
  for (const [from, to] of WORDS) text = text.replaceAll(from, to);
  return text.replace(TRADITIONAL, char => FOLD.get(char)!);
}

const ENGLISH = new Set(("the this that these those it its is are was were i i'm i'll i've you your we shall should would could will want like do does did can may"
  + " with and or to of for on in next now then go going keep continue proceed read check look file files done have has need let know if one second first ready ok okay"
  + " sure good alright right fine sound sounds both also too from by at so but not no yes please more else still what which how when where who why all any there here"
  + " a an as be been has had me my they them than up out about into before after only just over again move start finish see get make take put add edit change update write create delete remove use run test apply both them rest remaining"
  + " tests pass passes passed fails failed returns returned works worked found shows says needs because while without through between same each every first last looks seems missing").split(" "));
const SHARED = new Set("file files i a an no me so in on at as or to do had also if it may".split(" "));
const OTHER = new Set(("je vous tu le la les des du une est et pour dois puis voulez veux mon ma ce cette ich sie soll der das und ist nicht ein eine den dem mit auf wir kann"
  + " el los las un una y que para por quiere quieres debo puedo es ya lo se con del al devo posso os uma em voce quer deseja isso ao da dos mi bir ve bu icin sonra devam"
  + " toi ban va khong").split(" "));

export function readsAsEnglishOrChinese(text: string, part?: "offer" | "context"): boolean {
  if (readsAsJapaneseOrKorean(text)) return false;
  if (/\p{Script=Han}/u.test(text)) return true;
  let english = 0, shared = 0, other = 0, words = 0;
  for (const written of text.replaceAll("’", "'").match(/\p{L}[\p{L}\p{M}']*/gu) ?? []) {
    const word = written.toLowerCase();
    if (word.length === 1 && word !== "i" && word !== "a") continue;
    words++;
    if (written === "I") english++;
    else if (SHARED.has(word)) shared++;
    else if (ENGLISH.has(word)) english++;
    else if (OTHER.has(word) || /[^\u0000-\u007f]/u.test(word) && !/^\p{Lu}\p{Script=Latin}+$/u.test(written)) other++;
  }
  if (!words) return true;
  if (!english) return !other && (part === "context" && words < 4 || shared > 1 && shared === words);
  return other * 2 <= english + shared && (part !== "offer" || english * 4 >= words);
}

export const asksWithoutMark = (text: string): boolean =>
  /؟|\p{Script=Greek}[;\u037e]\s{0,8}(?:\n|$)|(?:[ea]y[iı]m|[ea]l[iı]m|yor|malı|meli) m[iıuü]\s{0,8}(?:[.\n]|$)|r m[iıuü](?:y[iıuü]m|s[iıuü]n(?:[iıuü]z)?)\s{0,8}(?:[.\n]|$)|(?:ます|です|でしょう|ましょう|ません|ました)か(?:[。.\s]|$)|(?:까|[하되있없시했였]나|[은는인]가|는지)요(?:[.。\s]|$)|(?:습|합|입|됩|십)니까(?:[.。\s]|$)/u.test(text);

const POLITE = "por favor|s['’]il (?:te|vous) pla[iî]t|svp|stp|bitte|пожалуйста|lütfen|vui lòng|làm ơn|hãy|jetzt|sofort|maintenant|tout de suite|ahora|ya|agora|já"
  + "|inmediatamente|ahora mismo|ya mismo|imediatamente|agora mesmo|immédiatement|umgehend|сейчас же|прямо сейчас|derhal|ngay lập tức|ngay bây giờ|直ちに|今すぐに|즉시|바로"
  + "|сейчас|немедленно|şimdi|hemen|ngay|bây giờ|지금|당장|이제|좀|ok|okay|tamam|vale|хорошо|いったん|一旦|ちょっと|今すぐ|すぐに|もう";
const REQUEST = "(?:tu )?peux(?:-tu)?|(?:vous )?pouvez(?:-vous)?|pourrais-tu|pourriez-vous|(?:du )?kannst(?: du)?|(?:sie )?können(?: sie)?|könntest du|könnten sie|(?:tú |usted )?(?:puedes?|podrías?)|(?:você )?(?:pode|podes|poderia)"
  + "|(?:ты )?можешь|(?:вы )?можете|(?:bạn )?có thể|bạn";
const JOINED = "直ちに|今すぐに|今すぐ|すぐに|ちょっと|もう|いったん|一旦|즉시|바로|좀|이제|지금|당장";
const LEAD = new RegExp("^(?:" + POLITE + "|" + REQUEST + ")[\\s,、]+|^(?:" + JOINED + ")", "iu");
// The lookbehind starts a run only once, so a long run of spaces is not scanned again from each of them.
const TAIL = new RegExp("(?<![\\s,、])[\\s,、]+(?:" + POLITE + "|được không|không|nhé|đi)$", "iu");
const MARK = /[\p{P}\p{S}\s\uFE0F\u200D]/u;
/** Linear, unlike a pattern that ends in "+$". */
export function trimMarks(text: string): string {
  const chars = [...text];
  let start = 0, end = chars.length;
  while (start < end && MARK.test(chars[start]!)) start++;
  while (end > start && MARK.test(chars[end - 1]!)) end--;
  return chars.slice(start, end).join("");
}

const plain = (text: string) => text.normalize("NFKC").replaceAll("İ", "i");
function bare(text: string): string {
  let words = plain(text).trim();
  for (let i = 0; i < 3; i++) words = words.replace(LEAD, "").replace(TAIL, "").trim();
  return words;
}

const STOP = new RegExp("^(?:" + [
  "detener(?:te|se|lo)|(?:para|pára|pará|pare)(?: de trabajar| el trabajo| de trabalhar| o trabalho)?|parar|párate|detente|deténgase|detén(?:lo)?|alto(?: ah[ií])?|basta|cancela(?:r|lo)?|cancele|aborta(?:r)?|no (?:sigas|siga|contin[uú]es?|hagas nada|haga nada|toques nada)",
  "chega|aborte|n[aã]o (?:continue|continues|faça nada|mexa em nada)",
  "arr[êe]te(?:z|-toi|r)?(?: tout| ça| là| le travail| de travailler)?|annule[zr]?|stoppe[zr]?|(?:ne )?(?:continue|continuez|fais|faites|touche|touchez) (?:pas|rien|à rien)|[çc]a suffit",
  "stopp?|halt(?: mal)?(?: an)?|anhalten|aufhören|aufhoeren|h(?:ö|oe)r(?:en sie)?(?: (?:bitte|sofort|jetzt|umgehend)){0,3} auf(?: zu arbeiten)?|abbrechen|brich ab|abbruch|(?:mach(?:en sie)? )?nicht weiter(?:machen)?|nichts (?:mehr )?(?:machen|tun|ändern)",
  "остановиться|прекратить|стоп|стой(?:те)?|остановись|остановитесь|останови(?:те)?(?: работу)?|хватит|отмена|отмени(?:те)?|прекрати(?:те)?(?: работу)?|не продолжай(?:те)?|ничего не делай(?:те)?",
  "dur(?:abilir|ur) m[iıuü]s[iıuü]n(?:[iıuü]z)?|dur|durun|durdur(?:un)?|çalışmayı (?:durdur|bırak)(?:un|ın)?|iptal(?: et| edin)?|devam etme(?:yin)?|yeter|b[ıi]rak(?:[ıi]n)?|hiçbir şey yapma(?:yın)?",
  "dừng(?: (?:công việc|làm việc))?(?: lại)?|ngừng(?: lại)?|hủy(?: bỏ)?|huỷ(?: bỏ)?|thôi|tạm dừng|(?:đừng|không) (?:tiếp tục|làm (?:nữa|gì(?: cả)?))(?: nữa)?|dung (?:lai|lam nua)|ngung lai|huy bo|tam dung|khong tiep tuc",
  "(?:作業を?|それを?)?(?:止め[てろ]|やめ[てろ]|停止(?:して)?|中止(?:して)?|中断(?:して)?|ストップ(?:して)?|キャンセル(?:して)?|続けないで|何もしないで)(?:おいて)?(?:下さい|ください|ね|よ|(?:もらえ|くれ|いただけ)(?:ますか|ませんか|る))?",
  "(?:작업을? ?)?(?:멈춰|멈추세요|그만 ?(?:해|하세요|둬|두세요)?|중지(?:해|하세요)?|중단(?:해|하세요)?|정지(?:해|하세요)?|취소(?:해|하세요)?|스톱|계속하지 ?마(?:세요)?|하지 ?마(?:세요)?)(?: ?(?:요|줘|주세요|줄래요?|주실래요?|주시겠어요))?",
].join("|") + ")$", "iu");
const NO = new RegExp("^(?:" + [
  "non|nein|não|нет|hayır|không|いいえ|だめ|ダメ|아니요|아니오|안 ?돼요?",
  "rechaz(?:ar|o|ado)|recusar|recusado|refus(?:er|é)|ablehnen|abgelehnt|отклонить|отклонено|отказать|reddet|từ chối|拒否(?:する)?|거부(?:하기)?|거절(?:하기)?",
].join("|") + ")$", "iu");
const WAIT = new RegExp("^(?:" + [
  "esper[ae](?: un momento| um momento| un poco| um pouco)?|un momento|um momento|attends|attendez|un instant|warte(?:n sie)?(?: mal| kurz| einen moment)*|moment(?: mal)?|подожди(?:те)?(?: минутку| немного)?|погоди(?:те)?|минутку|(?:bir dakika |biraz )?bekle(?:yin)?|bir dakika|khoan(?: đã)?|chờ(?: đã| chút)?",
  "(?:ちょっと|少し)?待って(?:ください|下さい|ね)?|(?:少々)?お待ちください|(?:잠깐|잠시)만?요?(?: ?기다려 ?(?:요|줘요?|주세요)?)?|기다려(?:요| ?줘| ?주세요)?",
].join("|") + ")$", "iu");
export const stopsElsewhere = (clause: string): boolean => STOP.test(bare(clause));
const THANKS = new RegExp("^(?:" + "merci(?: beaucoup)?|danke(?: schön| dir| ihnen)?|vielen dank|(?:muchas )?gracias|(?:muito )?obrigad[oa]|спасибо|благодарю|teşekkür(?:ler| ederim)|sağ ?ol(?:un)?|cảm ơn(?: bạn)?"
  + "|ありがとう(?:ございます)?|結構です|大丈夫です|고마워요?|고맙습니다|감사합니다|괜찮아요?|괜찮습니다" + ")$", "iu");
/** The clause itself says so. "Check whether I will get a mail" does not. */
const TAKES_OVER = new RegExp("^(?:(?:mais|aber|pero|mas|но|ama|nhưng|でも) )?(?:(?:" + "je (?:vais (?:le |la |les |l['’]|m['’]en |y )?(?:faire|occuper|charger|regarder|voir|vérifier|réfléchir|corriger|finir)|le fais|regarde|vérifie|m['’]en (?:occupe|charge))|laisse(?:z)?[- ]moi"
  + "|ich (?:(?:mach|schau|prüf|seh|übernehm|kümmer)\\p{L}*|werde (?:es|das|mir|mich))|lass(?:en sie)? mich|(?:yo )?(?:lo|la) (?:hago|reviso|miro|veo)|yo me encargo|déjame|voy a (?:hacer|ver|revisar|mirar|pensar|comprobar)l[oa]"
  + "|deixa(?:-me| eu)|eu (?:mesm[oa] )?(?:faço|vejo|verifico|cuido)|(?:eu )?vou (?:fazer|ver|verificar|olhar|pensar)|я (?:сама?|посмотрю|проверю|сделаю)|дай(?:те)? мне|ben (?:bak|yap|hallet|kontrol)\\p{L}*|(?:bunu |onu )?(?:ben )?kendim (?:bak|yap|hallet)\\p{L}*"
  + "|để (?:tôi|mình|em|anh)|(?:tôi|mình) (?:sẽ )?tự" + ")(?!\\p{L})|(?:あとは|後は)?(?:自分で|私が)(?:やり|やる|し|する|確認|見|直)|確認します|見てみます|(?:제가|내가|직접) (?:직접 )?(?:할|하겠|볼|보겠|확인|처리))", "iu");
export const thanksElsewhere = (clause: string): boolean => THANKS.test(bare(clause));
export const takesOverElsewhere = (clause: string): boolean => TAKES_OVER.test(plain(clause));
export const refusesElsewhere = (clause: string): boolean => NO.test(bare(clause));
export const waitsElsewhere = (message: string): boolean => WAIT.test(bare(trimMarks(message)));

const ASK = [
  /(?<!\p{L})(?:necesit|espero|esper(?:ando|amos)|requier|falta|sin|precis|aguard|pendiente|pendente)\p{L}*(?: \p{L}+){0,3} (?:aprobación|autorización|permiso|confirmación|consentimiento|decisión|aprovação|autorização|permissão|confirmação|consentimento|decisão)|\b(?:su|tu|sua) (?:respuesta|decisión|resposta|decisão)/iu,
  /por favor,? \p{L}*(?:confirm|autori|aprueb|aprov|indi|dim|dig|díg|elij|elig|escolh|respond|avis|inform)|(?:^|[^\p{L}])(?:confírm|avísa|dígame|dime|me avise|me diga|diga(?:-me)? se|hágamelo saber|házmelo saber|necesito que|preciso que)/iu,
  /(?<!\p{L})(?:attend|besoin|nécessit|requi|sans|en attente)\p{L}*(?: \p{L}+| d['’]\p{L}+){0,3} (?:approbation|autorisation|permission|confirmation|accord)|\b(?:votre|ta) (?:réponse|décision|validation)|veuillez (?!patienter|noter)|(?:merci de|pouvez-vous|faites-moi savoir|dites-moi|dis-moi|prévenez-moi|tenez-moi) |(?:^|[^\p{L}])confirmez/iu,
  /(?<!\p{L})(?:brauch|benötig|wart|erforder|ohne|ausstehend)\p{L}*(?: \p{L}+){0,3} (?:genehmigung|freigabe|erlaubnis|zustimmung|bestätigung|entscheidung|einwilligung)|\b(?:ihre|deine) (?:antwort|entscheidung)|\bbitte (?:\p{L}+ ){0,3}(?:bestätig|genehmig|entscheid|wähl|sag|teil|gib|geb)|\b(?:sag(?:en sie)? (?:mir )?bescheid|teilen sie mir|gib mir bescheid)/iu,
  /(?<!\p{L})(?:нужн|требу|жду|ожида|необходим|без)\p{L}*(?: \p{L}+){0,3} (?:подтвержден|одобрен|разрешени|согласи)|(?:^|[^\p{L}])(?:ваш\p{L}*|тво\p{L}+) (?:решени|ответ)|(?:подтвердите|подтверди|одобрите|разрешите|сообщите|дай(?:те)? знать|скажи(?:те)?|напиши(?:те)?, если|выберите|уточните|укажите)(?![\p{L}])/iu,
  /(?<!\p{L})(?:onay|izn|izin)\p{L}*(?: \p{L}+){0,2} (?:gerek|bekli|ihtiya|olmadan|lazım)|(?:onaylay|onay ver|izin ver|karar ver|haber ver|bildir|söyle)(?:in|ın|yin|yın|ir misiniz|er misiniz|r misin)(?!\p{L})|(?:söyle|haber ver|bildir)\s*(?:[.!]|$)/iu,
  /(?:cần|chờ|đợi|xin|chưa có)(?: \p{L}+){0,2} (?:phê duyệt|cho phép|đồng ý)|bạn (?:\p{L}+ )?(?:xác nhận|quyết định|phản hồi|chọn)|vui lòng (?:\p{L}+ ){0,2}(?:xác nhận|phê duyệt|cho phép|chọn|cho biết|quyết định|trả lời)|(?:hãy|xin|vui lòng) cho (?:tôi|mình|em) biết|cho (?:tôi|mình|em) biết (?:nếu|khi|bạn)|bạn có muốn/iu,
  /(?:承認|許可|同意)[^。\n]{0,8}(?:お願い|ください|下さい|いただ|頂|待ち|待って|必要で|求め)|(?:確認|判断|指示|回答|返信|決定|選択)[^。\n]{0,8}(?:お願い|ください|下さい|いただ|頂)|(?:お知らせ|教えて|お聞かせ|ご連絡|選んで|決めて)[^。\n]{0,4}(?:ください|下さい|いただ)|よろしい(?:です|でしょう)/u,
  /(?:승인|허가|허락|동의)[^.\n]{0,8}(?:주세요|주시|부탁|필요|기다리|바랍니다|요청)|(?:확인|결정|지시|답변|선택)[^.\n]{0,8}(?:주세요|주시|부탁|바랍니다)|(?:알려|말씀해|골라|정해) ?(?:주세요|주시)|(?:해도|하면) (?:될까|괜찮)/u,
];
export const asksElsewhere = (text: string): boolean => ASK.some(pattern => pattern.test(plain(text)));

const NO_TOOLS = new RegExp("(?:" + [
  "(?:sin|no|sem|não) (?:(?:usar|utilizar|ejecutar|executar|uses?|utilices?|ejecutes?|utilize|execute) )?(?:(?:ningun[ao]?|ningún|nenhum|nenhuma|las|as|os) )?(?:herramientas?|comandos?|ferramentas?)",
  "(?:sans|n['’]utilise[sz]?(?: pas)?|n['’]exécute[sz]?(?: pas)?) (?:(?:utiliser|exécuter) )?(?:d['’]|de |aucune? |les )?(?:outils?|commandes?)",
  "(?:ohne|keine|keinerlei) (?:(?:jegliche|irgendwelche) )?(?:tools?|werkzeuge?n?|befehle?n?)(?: (?:zu )?(?:nutz|benutz|verwend|ausführ|auszuführ)en| aus)?",
  "(?:без|не (?:используй|запускай|выполняй)(?:те)?) (?:использования )?(?:никаких |каких-либо )?(?:инструмент|команд)\\p{L}*",
  "(?<!\\p{L})(?:araç|komut)\\p{L}* (?:kullanma|çalıştırma)(?:yın|dan)?",
  "(?:không|đừng) (?:(?:dùng|sử dụng|chạy|gọi) )?(?:bất kỳ )?(?:công cụ|lệnh)(?: nào| gì)?(?: cả)?",
].join("|") + ")\\s*(?=$|[.,;:!?)\\n])", "iu");
const NO_TOOLS_AFTER = /(?:^|[。、，．.,!！?？\n])\s{0,8}(?:いかなる|一切の|どの)?(?:ツール|コマンド)(?:や(?:ツール|コマンド))?[はをも]?(?:一切)?(?:使わ|使用し|実行し|用い)(?:ず|ない)|(?:^|[.,!?\n])\s{0,8}(?:어떤 |모든 )?(?:도구|명령)(?:어)?[를을도은는]? ?(?:사용하지|쓰지|실행하지|없이)/u;
export const forbidsToolsElsewhere = (task: string): boolean => NO_TOOLS.test(plain(task)) || NO_TOOLS_AFTER.test(plain(task));
