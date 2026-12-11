/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：今日塔罗，照 Treader（tr_tarot.c 的牌义表和选牌、tr_lock.c 的牌面和悬浮排版）移植：内置 78 张牌的牌义，
 * 按本地日期和设备 MAC 算出今天的牌（不联网），结果记在 TF 卡 TreaderOS/tarot.bin；画在锁屏壁纸上，每样东西按
 * 底下壁纸的亮度选黑字白边或白字黑边。只画塔罗这一块，唤醒提示由调用方画。
 *
 * English: The daily tarot, ported from Treader (the meaning table and the draw from tr_tarot.c, the card face and
 * floating layout from tr_lock.c): built-in meanings for the 78 cards and today's card from the local date and the
 * device MAC (offline), kept in TreaderOS/tarot.bin on the TF card; drawn over the lock wallpaper, each item black
 * with a white outline or white with a black outline by the brightness beneath it. Only the tarot block; the caller
 * draws the wake hint.
 *
 * 冻结：同一天同一台设备永远是同一张牌，换壁纸不影响；牌义和牌面图案照 Treader 原样，不改；不写 NVS 和 flash。
 * Frozen: one device gets the same card all day, regardless of the wallpaper; the meanings and the card art stay
 * exactly as Treader's; never writes NVS or flash.
 */

#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/stat.h>
#include <time.h>

#include "epdiy.h"
#include "tos_i18n.h"
#include "tos_ui.h"
#include "tos_ui_priv.h"
#include "ttf_font.h"

#ifdef ESP_PLATFORM
#include "esp_mac.h"
#endif

#define CARD_COUNT 78
#define TAROT_DIR "/sdcard/TreaderOS"
#define TAROT_FILE TAROT_DIR "/tarot.bin"
// 2025-01-01 之后才算对过时。/ The clock counts as set only after 2025-01-01.
#define TIME_VALID_AFTER 1735689600

// 一张牌：中文名、英文名，下标 0 正位、1 逆位。/ One card: Chinese and English names; index 0 upright, 1 reversed.
typedef struct {
    const char* name;
    const char* name_en;
    const char* keywords[2];
    const char* message[2];
    const char* advice[2];
} tarot_card_t;

/* ---- 牌义 / Meanings ---- */

// 大阿卡那 0～21，然后权杖、圣杯、宝剑、星币各 14 张（王牌到十、侍从、骑士、王后、国王）。
// Major arcana 0-21, then 14 each of Wands, Cups, Swords and Pentacles (Ace to Ten, Page, Knight, Queen, King).
static const tarot_card_t CARDS[CARD_COUNT] = {
    {N_("愚者"), "The Fool", {"BEGINNINGS · FREEDOM", "HESITATION · RISK"},
     {N_("新的旅程正在开始，放下包袱。"), N_("冲动之前，先看清脚下的路。")},
     {N_("迈出第一步就好。"), N_("慢一点再出发。")}},
    {N_("魔术师"), "The Magician", {"WILL · SKILL", "DOUBT · SCATTER"},
     {N_("你手里已有需要的一切。"), N_("精力分散，事情难有进展。")},
     {N_("专注做好一件事。"), N_("先理清手头的事。")}},
    {N_("女祭司"), "The High Priestess", {"INTUITION · SILENCE", "NOISE · DOUBT"},
     {N_("答案在安静处，听听内心。"), N_("外界太吵，你听不清自己。")},
     {N_("少说多听。"), N_("给自己一点独处。")}},
    {N_("皇后"), "The Empress", {"ABUNDANCE · CARE", "NEGLECT · EXCESS"},
     {N_("付出的关心正在开花结果。"), N_("照顾别人时，别忘了自己。")},
     {N_("好好照顾自己。"), N_("留一点给自己。")}},
    {N_("皇帝"), "The Emperor", {"ORDER · STRUCTURE", "RIGIDITY · CONTROL"},
     {N_("定好规则，事情会更稳。"), N_("抓得太紧，反而失去控制。")},
     {N_("做个清楚的计划。"), N_("试着放手一点。")}},
    {N_("教皇"), "The Hierophant", {"TRADITION · LEARNING", "REBELLION · NEW PATHS"},
     {N_("向有经验的人请教会有收获。"), N_("老办法不一定适合现在的你。")},
     {N_("听听前辈的意见。"), N_("走自己的路。")}},
    {N_("恋人"), "The Lovers", {"CHOICE · HARMONY", "IMBALANCE · INDECISION"},
     {N_("用心做出选择，关系会更近。"), N_("心意不一，先和自己对话。")},
     {N_("真诚地表达。"), N_("想清楚再决定。")}},
    {N_("战车"), "The Chariot", {"DRIVE · VICTORY", "DRIFT · DELAY"},
     {N_("坚定方向，你会冲过难关。"), N_("方向不明，力气用错了地方。")},
     {N_("一鼓作气。"), N_("先定好目标。")}},
    {N_("力量"), "Strength", {"COURAGE · PATIENCE", "SELF-DOUBT · FATIGUE"},
     {N_("温柔的坚持比蛮力更有用。"), N_("别怀疑自己，你比想的强。")},
     {N_("耐心对待难事。"), N_("休息后再试。")}},
    {N_("隐士"), "The Hermit", {"REFLECTION · SOLITUDE", "ISOLATION · WITHDRAWAL"},
     {N_("独处让你看清方向。"), N_("躲得太久，该出来走走了。")},
     {N_("读几页书，想一想。"), N_("联系一位老朋友。")}},
    {N_("命运之轮"), "Wheel of Fortune", {"CHANGE · LUCK", "SETBACK · RESISTANCE"},
     {N_("转机正在到来，顺势而行。"), N_("运气起伏，稳住心态。")},
     {N_("抓住眼前的机会。"), N_("别急，等一等。")}},
    {N_("正义"), "Justice", {"FAIRNESS · TRUTH", "BIAS · AVOIDANCE"},
     {N_("公平对待，结果会让人满意。"), N_("有些事还没说清，别回避。")},
     {N_("实话实说。"), N_("面对该负的责任。")}},
    {N_("倒吊人"), "The Hanged Man", {"PAUSE · NEW VIEW", "STALLING · RESISTANCE"},
     {N_("停一停，换个角度看问题。"), N_("原地等待太久，该行动了。")},
     {N_("先放下，不急。"), N_("做个小决定。")}},
    {N_("死神"), "Death", {"ENDING · RENEWAL", "CLINGING · FEAR"},
     {N_("旧的结束，新的才会开始。"), N_("不肯放手，让你停在原地。")},
     {N_("清理一件旧事。"), N_("试着告别过去。")}},
    {N_("节制"), "Temperance", {"BALANCE · MODERATION", "EXCESS · HASTE"},
     {N_("慢慢调和，一切会刚刚好。"), N_("节奏太乱，需要找回平衡。")},
     {N_("凡事留有余地。"), N_("规律作息。")}},
    {N_("恶魔"), "The Devil", {"TEMPTATION · ATTACHMENT", "RELEASE · CLARITY"},
     {N_("小心让你上瘾的东西。"), N_("你正在挣脱束缚，继续。")},
     {N_("少看一会手机。"), N_("坚持好习惯。")}},
    {N_("高塔"), "The Tower", {"UPHEAVAL · REVEAL", "AVERTED · DELAY"},
     {N_("突然的变化会带来真相。"), N_("危机可以避开，早做准备。")},
     {N_("保持冷静。"), N_("检查身边的隐患。")}},
    {N_("星星"), "The Star", {"HOPE · FAITH", "DOUBT · WEARINESS"},
     {N_("保持耐心，新的机会正在靠近。"), N_("暂时失望，希望并没有走远。")},
     {N_("相信直觉，勇敢尝试。"), N_("给自己一点鼓励。")}},
    {N_("月亮"), "The Moon", {"INTUITION · DREAMS", "CONFUSION · CLARITY"},
     {N_("事情未明，别急着下结论。"), N_("迷雾正在散去，真相浮现。")},
     {N_("相信感觉，慢慢看。"), N_("把担心写下来。")}},
    {N_("太阳"), "The Sun", {"JOY · SUCCESS", "DIM · DELAYED JOY"},
     {N_("阳光明媚，今天适合开心。"), N_("好事稍晚一点，但会来的。")},
     {N_("和喜欢的人分享。"), N_("保持乐观。")}},
    {N_("审判"), "Judgement", {"AWAKENING · CALLING", "SELF-CRITICISM · DOUBT"},
     {N_("回顾过去，你会听见新的召唤。"), N_("别对自己太苛刻。")},
     {N_("原谅过去的自己。"), N_("看到自己的进步。")}},
    {N_("世界"), "The World", {"COMPLETION · WHOLENESS", "UNFINISHED · DELAY"},
     {N_("一段旅程圆满完成。"), N_("只差最后一步，别放弃。")},
     {N_("为自己庆祝一下。"), N_("把收尾做好。")}},
    {N_("权杖王牌"), "Ace of Wands", {"INSPIRATION · SPARK", "DELAY · DOUBT"},
     {N_("灵感闪现，马上动手试试。"), N_("热情不足，计划迟迟不动。")},
     {N_("把想法记下来。"), N_("先做最小的一步。")}},
    {N_("权杖二"), "Two of Wands", {"PLANNING · VISION", "FEAR · INDECISION"},
     {N_("眼光放远，规划下一步。"), N_("犹豫太久，机会会溜走。")},
     {N_("列一张清单。"), N_("今天就定下来。")}},
    {N_("权杖三"), "Three of Wands", {"EXPANSION · PROGRESS", "OBSTACLES · DELAY"},
     {N_("努力有了回音，继续前进。"), N_("进展慢了点，别着急。")},
     {N_("保持节奏。"), N_("调整一下计划。")}},
    {N_("权杖四"), "Four of Wands", {"CELEBRATION · HOME", "TENSION · TRANSITION"},
     {N_("适合和家人朋友聚一聚。"), N_("家里有点小摩擦，多体谅。")},
     {N_("约人吃顿饭。"), N_("先说声谢谢。")}},
    {N_("权杖五"), "Five of Wands", {"COMPETITION · CLASH", "AVOIDANCE · TRUCE"},
     {N_("意见不同很正常，别动气。"), N_("争吵渐息，可以好好谈谈。")},
     {N_("就事论事。"), N_("主动和解。")}},
    {N_("权杖六"), "Six of Wands", {"RECOGNITION · WIN", "EGO · DOUBT"},
     {N_("你的付出会被看见。"), N_("别太在意别人的评价。")},
     {N_("大方接受称赞。"), N_("做好自己。")}},
    {N_("权杖七"), "Seven of Wands", {"DEFENSE · RESOLVE", "OVERWHELM · RETREAT"},
     {N_("守住立场，你有理由坚持。"), N_("压力太大时，可以退一步。")},
     {N_("别轻易让步。"), N_("挑重要的守。")}},
    {N_("权杖八"), "Eight of Wands", {"SPEED · NEWS", "DELAY · FRUSTRATION"},
     {N_("消息很快到来，事情加速。"), N_("事情卡住了，耐心等待。")},
     {N_("及时回复。"), N_("先做别的事。")}},
    {N_("权杖九"), "Nine of Wands", {"RESILIENCE · PERSISTENCE", "EXHAUSTION · DEFENSIVENESS"},
     {N_("快到终点了，再坚持一下。"), N_("太累了，允许自己休息。")},
     {N_("别现在放弃。"), N_("早点睡。")}},
    {N_("权杖十"), "Ten of Wands", {"BURDEN · DUTY", "RELIEF · LETTING GO"},
     {N_("担子太重，试着分出去。"), N_("放下一些，脚步会轻松。")},
     {N_("请人帮一把。"), N_("删掉一项待办。")}},
    {N_("权杖侍从"), "Page of Wands", {"CURIOSITY · NEWS", "IMPATIENCE · DISTRACTION"},
     {N_("好奇心会带你发现新东西。"), N_("想法太多，难以落地。")},
     {N_("学一点新知识。"), N_("一次只做一件。")}},
    {N_("权杖骑士"), "Knight of Wands", {"ADVENTURE · ENERGY", "HASTE · RECKLESSNESS"},
     {N_("充满干劲，适合出发。"), N_("冲得太快，容易出错。")},
     {N_("出去走一走。"), N_("做事前检查一遍。")}},
    {N_("权杖王后"), "Queen of Wands", {"CONFIDENCE · WARMTH", "JEALOUSY · INSECURITY"},
     {N_("自信让你闪闪发光。"), N_("别和别人比较。")},
     {N_("大方展示自己。"), N_("欣赏自己的长处。")}},
    {N_("权杖国王"), "King of Wands", {"LEADERSHIP · VISION", "IMPULSE · ARROGANCE"},
     {N_("你有带领大家的能力。"), N_("听听别人，别一意孤行。")},
     {N_("主动承担一点。"), N_("多问一句。")}},
    {N_("圣杯王牌"), "Ace of Cups", {"LOVE · NEW FEELINGS", "BLOCKED · EMPTY"},
     {N_("心里涌出新的温暖。"), N_("情绪压着，找个出口。")},
     {N_("对人说声谢谢。"), N_("写写日记。")}},
    {N_("圣杯二"), "Two of Cups", {"PARTNERSHIP · UNION", "IMBALANCE · TENSION"},
     {N_("两个人的默契正在加深。"), N_("关系有点失衡，沟通一下。")},
     {N_("多陪陪身边人。"), N_("好好聊一聊。")}},
    {N_("圣杯三"), "Three of Cups", {"FRIENDSHIP · JOY", "OVERINDULGENCE · GOSSIP"},
     {N_("朋友会带来快乐。"), N_("热闹过后，留点时间给自己。")},
     {N_("联系一位好友。"), N_("少说闲话。")}},
    {N_("圣杯四"), "Four of Cups", {"CONTEMPLATION · APATHY", "AWARENESS · NEW INTEREST"},
     {N_("别只盯着缺的，看看拥有的。"), N_("重新提起兴趣，接受邀请。")},
     {N_("数一数小幸福。"), N_("答应一次邀请。")}},
    {N_("圣杯五"), "Five of Cups", {"LOSS · REGRET", "ACCEPTANCE · MOVING ON"},
     {N_("失去的已过去，留下的还在。"), N_("伤心慢慢平复，向前看。")},
     {N_("看看还剩什么。"), N_("原谅自己。")}},
    {N_("圣杯六"), "Six of Cups", {"NOSTALGIA · KINDNESS", "LIVING IN THE PAST"},
     {N_("温暖的回忆让人安心。"), N_("别困在过去，活在当下。")},
     {N_("翻翻旧照片。"), N_("计划一件新事。")}},
    {N_("圣杯七"), "Seven of Cups", {"CHOICES · DREAMS", "CLARITY · FOCUS"},
     {N_("选择太多，挑最实在的。"), N_("幻想散去，目标更清楚。")},
     {N_("分清想要和需要。"), N_("专注一个目标。")}},
    {N_("圣杯八"), "Eight of Cups", {"WALKING AWAY · SEARCH", "STAGNATION · FEAR"},
     {N_("该放下不再适合的东西。"), N_("想走又不敢走，再想想。")},
     {N_("勇敢说再见。"), N_("听听内心。")}},
    {N_("圣杯九"), "Nine of Cups", {"CONTENTMENT · WISH", "GREED · DISSATISFACTION"},
     {N_("小小的心愿可能实现。"), N_("知足才会快乐。")},
     {N_("许个愿吧。"), N_("少买一样东西。")}},
    {N_("圣杯十"), "Ten of Cups", {"HARMONY · FAMILY", "DISCONNECT · STRAIN"},
     {N_("家的温暖是最好的礼物。"), N_("家人之间需要多一点耐心。")},
     {N_("给家人打个电话。"), N_("先听对方说。")}},
    {N_("圣杯侍从"), "Page of Cups", {"SENSITIVITY · SURPRISE", "MOODINESS · IMMATURITY"},
     {N_("一个小惊喜在等你。"), N_("情绪起伏大，先稳一稳。")},
     {N_("保持开放的心。"), N_("深呼吸三次。")}},
    {N_("圣杯骑士"), "Knight of Cups", {"ROMANCE · INVITATION", "MOODINESS · FANTASY"},
     {N_("一份邀请或心意正在路上。"), N_("别只凭感觉做决定。")},
     {N_("回应别人的好意。"), N_("看看实际情况。")}},
    {N_("圣杯王后"), "Queen of Cups", {"COMPASSION · CALM", "OVERWHELM · DEPENDENCE"},
     {N_("你的体贴让人安心。"), N_("照顾好自己的情绪。")},
     {N_("倾听别人的心事。"), N_("留点空间给自己。")}},
    {N_("圣杯国王"), "King of Cups", {"BALANCE · DIPLOMACY", "MOODINESS · CONTROL"},
     {N_("冷静处理，情绪不会失控。"), N_("情绪起伏时先别做决定。")},
     {N_("温和地坚持。"), N_("等心平再说。")}},
    {N_("宝剑王牌"), "Ace of Swords", {"CLARITY · TRUTH", "CONFUSION · MISJUDGMENT"},
     {N_("思路清晰，适合做决定。"), N_("想法混乱，先别下判断。")},
     {N_("说出真实想法。"), N_("收集更多信息。")}},
    {N_("宝剑二"), "Two of Swords", {"STALEMATE · CHOICE", "OVERLOAD · RELEASE"},
     {N_("两难之间，先停一停。"), N_("信息太多，选一个就好。")},
     {N_("列出利弊。"), N_("相信第一感觉。")}},
    {N_("宝剑三"), "Three of Swords", {"HEARTBREAK · SORROW", "HEALING · FORGIVENESS"},
     {N_("难过是正常的，允许自己哭。"), N_("伤口在慢慢愈合。")},
     {N_("找人倾诉。"), N_("原谅一个人。")}},
    {N_("宝剑四"), "Four of Swords", {"REST · RECOVERY", "RESTLESSNESS · BURNOUT"},
     {N_("休息是为了走更远。"), N_("再不休息会累坏的。")},
     {N_("今天早点休息。"), N_("放下工作一会。")}},
    {N_("宝剑五"), "Five of Swords", {"CONFLICT · TENSION", "RECONCILIATION · LESSON"},
     {N_("赢了争论，可能输了关系。"), N_("争执过去，可以和好了。")},
     {N_("退一步海阔天空。"), N_("先道个歉。")}},
    {N_("宝剑六"), "Six of Swords", {"TRANSITION · MOVING ON", "RESISTANCE · BAGGAGE"},
     {N_("离开困境，慢慢变好。"), N_("放不下的事拖住了你。")},
     {N_("向前看。"), N_("整理一下思绪。")}},
    {N_("宝剑七"), "Seven of Swords", {"STRATEGY · CAUTION", "CONFESSION · CONSCIENCE"},
     {N_("做事讲方法，也要讲诚信。"), N_("坦白比隐瞒更轻松。")},
     {N_("留心细节。"), N_("说出实情。")}},
    {N_("宝剑八"), "Eight of Swords", {"RESTRICTION · FEAR", "FREEDOM · NEW VIEW"},
     {N_("困住你的多是想法本身。"), N_("束缚正在松开，你自由了。")},
     {N_("换个想法试试。"), N_("迈出一小步。")}},
    {N_("宝剑九"), "Nine of Swords", {"WORRY · ANXIETY", "HOPE · RELIEF"},
     {N_("担心的事多半不会发生。"), N_("焦虑在减轻，情况在好转。")},
     {N_("睡前别想太多。"), N_("跟人聊聊。")}},
    {N_("宝剑十"), "Ten of Swords", {"ENDING · LOW POINT", "RECOVERY · RISING"},
     {N_("最难的时候已经过去。"), N_("从谷底慢慢爬起来。")},
     {N_("善待自己。"), N_("一步一步来。")}},
    {N_("宝剑侍从"), "Page of Swords", {"CURIOSITY · ALERTNESS", "GOSSIP · HASTE"},
     {N_("多问多看，会有发现。"), N_("说话前想一想。")},
     {N_("保持好奇。"), N_("少评论别人。")}},
    {N_("宝剑骑士"), "Knight of Swords", {"AMBITION · ACTION", "IMPULSE · CARELESSNESS"},
     {N_("目标明确，快速行动。"), N_("急躁容易伤人伤己。")},
     {N_("说做就做。"), N_("放慢语速。")}},
    {N_("宝剑王后"), "Queen of Swords", {"CLARITY · INDEPENDENCE", "COLDNESS · BITTERNESS"},
     {N_("清醒独立，看得很透。"), N_("别让过去的伤变成冷漠。")},
     {N_("直接但温和地说。"), N_("放软一点。")}},
    {N_("宝剑国王"), "King of Swords", {"AUTHORITY · REASON", "HARSHNESS · MISUSE"},
     {N_("理性判断会帮你解决问题。"), N_("讲理也要讲人情。")},
     {N_("用事实说话。"), N_("体谅对方。")}},
    {N_("星币王牌"), "Ace of Pentacles", {"OPPORTUNITY · PROSPERITY", "MISSED CHANCE · POOR PLAN"},
     {N_("一个实际的机会出现了。"), N_("计划不够实际，再算一算。")},
     {N_("认真把握。"), N_("检查预算。")}},
    {N_("星币二"), "Two of Pentacles", {"BALANCE · ADAPT", "OVERLOAD · DISORDER"},
     {N_("灵活应对，事事兼顾。"), N_("事情太多，顾此失彼。")},
     {N_("排好先后顺序。"), N_("推掉一件事。")}},
    {N_("星币三"), "Three of Pentacles", {"TEAMWORK · CRAFT", "DISCORD · SLOPPINESS"},
     {N_("合作会让事情更好。"), N_("配合不顺，先对齐目标。")},
     {N_("听听同伴的意见。"), N_("把分工说清楚。")}},
    {N_("星币四"), "Four of Pentacles", {"SECURITY · SAVING", "GREED · RELEASE"},
     {N_("守住所得，稳中求进。"), N_("握得太紧，反而失去。")},
     {N_("存一点钱。"), N_("大方一点。")}},
    {N_("星币五"), "Five of Pentacles", {"HARDSHIP · WORRY", "RECOVERY · HELP"},
     {N_("困难只是暂时的，别怕求助。"), N_("最难的日子正在过去。")},
     {N_("接受帮助。"), N_("感谢帮过你的人。")}},
    {N_("星币六"), "Six of Pentacles", {"GENEROSITY · SHARING", "DEBT · IMBALANCE"},
     {N_("给予和接受都是福气。"), N_("付出要量力而行。")},
     {N_("帮别人一个小忙。"), N_("别勉强自己。")}},
    {N_("星币七"), "Seven of Pentacles", {"PATIENCE · INVESTMENT", "IMPATIENCE · WASTE"},
     {N_("耕耘还需时间，耐心等待。"), N_("别急着看结果。")},
     {N_("坚持每天一点。"), N_("调整方法。")}},
    {N_("星币八"), "Eight of Pentacles", {"DILIGENCE · SKILL", "PERFECTIONISM · BOREDOM"},
     {N_("专注练习，手艺会更好。"), N_("别追求完美，完成更重要。")},
     {N_("把一件事做精。"), N_("先做完再做好。")}},
    {N_("星币九"), "Nine of Pentacles", {"INDEPENDENCE · REWARD", "OVERWORK · SHALLOW"},
     {N_("努力换来了自在的生活。"), N_("别只顾工作，生活也重要。")},
     {N_("犒劳一下自己。"), N_("给生活留时间。")}},
    {N_("星币十"), "Ten of Pentacles", {"LEGACY · STABILITY", "INSTABILITY · LOSS"},
     {N_("长久的积累带来安稳。"), N_("家里的财务要多留心。")},
     {N_("想想长远的事。"), N_("记一记账。")}},
    {N_("星币侍从"), "Page of Pentacles", {"LEARNING · FOCUS", "LAZINESS · DELAY"},
     {N_("适合学一项新技能。"), N_("拖延会让事情更难。")},
     {N_("开始一门课。"), N_("现在就开始。")}},
    {N_("星币骑士"), "Knight of Pentacles", {"STEADY · DILIGENT", "STUCK · DULL"},
     {N_("稳扎稳打，必有收获。"), N_("太按部就班，缺少变化。")},
     {N_("按计划推进。"), N_("换个新方式。")}},
    {N_("星币王后"), "Queen of Pentacles", {"NURTURING · PRACTICAL", "SELF-NEGLECT · WORRY"},
     {N_("把日子过好，就是成就。"), N_("照顾家人，也要照顾自己。")},
     {N_("做一顿好吃的。"), N_("给自己放个假。")}},
    {N_("星币国王"), "King of Pentacles", {"SECURITY · SUCCESS", "MATERIALISM · RIGIDITY"},
     {N_("踏实经营，成果稳定。"), N_("别只看钱，也看人情。")},
     {N_("守住好习惯。"), N_("关心身边人。")}},
};

/* ---- 选牌 / The draw ---- */

// 今天的牌：0～21 大阿卡那，22 起每组 14 张：权杖、圣杯、宝剑、星币。/ Today's card: 0-21 major, then 14 each of
// Wands, Cups, Swords, Pentacles.
static bool s_have;
static int s_index;
static bool s_reversed;
static uint32_t s_key;   // 记下的那 4 字节（日期和牌）/ The stored 4 bytes (date and card)

// 日期和设备 MAC 混成一个数：同一天同一台设备不变，不同设备不同。电脑上测试用固定的假 MAC。
// Mix the date and the device MAC: fixed for one device on one day, different across devices. Host tests use a fixed
// fake MAC.
static uint32_t day_hash(uint32_t day) {
#ifdef ESP_PLATFORM
    uint8_t mac[6] = {0};
    (void)esp_read_mac(mac, ESP_MAC_BASE);
#else
    const uint8_t mac[6] = {0x24, 0x6f, 0x28, 0x12, 0x34, 0x56};
#endif
    uint32_t h = 2166136261u;
    for (int i = 0; i < 6; i++) h = (h ^ mac[i]) * 16777619u;
    for (int i = 0; i < 4; i++) h = (h ^ ((day >> (8 * i)) & 0xff)) * 16777619u;
    h ^= h >> 15;
    h *= 0x2c1b3c6du;
    h ^= h >> 12;
    return h;
}

bool tos_ui_tarot_today(void) {
    // 记下的结果（4 字节小端）：高 24 位是日期 yyyymmdd 减 20000000，低 8 位是牌号乘 2 加逆位。/ The stored result
    // (4 bytes little-endian): the date as yyyymmdd minus 20000000 in the top 24 bits, card times 2 plus reversed in
    // the low 8.
    uint32_t saved = 0;
    bool have = false;
    FILE* f = fopen(TAROT_FILE, "rb");
    if (f) {
        uint8_t b[4];
        if (fread(b, 1, 4, f) == 4) {
            saved = (uint32_t)b[0] | (uint32_t)b[1] << 8 | (uint32_t)b[2] << 16 | (uint32_t)b[3] << 24;
            have = (saved & 0xff) < CARD_COUNT * 2;
        }
        fclose(f);
    }
    const time_t now = time(NULL);
    if (now > TIME_VALID_AFTER) {
        struct tm tm;
        localtime_r(&now, &tm);
        const uint32_t day = (uint32_t)(tm.tm_year + 1900) * 10000u + (uint32_t)(tm.tm_mon + 1) * 100u +
                             (uint32_t)tm.tm_mday;
        if (!have || (saved >> 8) != day - 20000000u) {
            const uint32_t hash = day_hash(day);
            saved = (day - 20000000u) << 8 | ((hash % CARD_COUNT) * 2 + ((hash >> 16) & 1));
            have = true;
            // 一天最多写一次；写不进去（没卡）也照样显示。/ At most one write a day; a failed write (no card) still
            // shows the card.
            mkdir(TAROT_DIR, 0755);
            f = fopen(TAROT_FILE, "wb");
            if (f) {
                const uint8_t b[4] = {(uint8_t)saved, (uint8_t)(saved >> 8), (uint8_t)(saved >> 16),
                                      (uint8_t)(saved >> 24)};
                (void)fwrite(b, 1, 4, f);
                fclose(f);
            }
        }
    }
    s_have = have;
    s_key = have ? saved : 0;
    if (!have) return false;
    s_index = (int)((saved & 0xff) / 2);
    s_reversed = saved & 1;
    return true;
}

/* ---- 悬浮文字 / Floating text ---- */

// 悬浮文字的两种颜色：字色和描边色，每样东西按自己底下的壁纸选；没有壁纸时不描边。/ The two colors of floating
// text, ink and outline, picked for each item from the wallpaper beneath it; no outline without a wallpaper.
static uint8_t s_ink, s_halo;
static bool s_outline;

// 区域偏暗用白字黑边，否则黑字白边；没画壁纸就是白底黑字。/ A darkish region takes white with a black outline, else
// black with white; without a wallpaper, black on white.
static void pick_colors(int x0, int y0, int x1, int y1) {
    const int lum = tos_ui_wallpaper_lum(x0, y0, x1, y1);
    const bool dark = lum >= 0 && lum < 128;
    s_outline = lum >= 0;
    s_ink = dark ? TUI_WHITE : TUI_BLACK;
    s_halo = dark ? TUI_BLACK : TUI_WHITE;
}

// 带反色描边的文字：先在八个方向用描边色画，再画字。/ Text with a contrasting outline: the outline color in eight
// directions first, then the text.
static void float_text(int x, int y, int px, const char* text, enum EpdFontFlags align, bool bold) {
    if (!text || !text[0]) return;
    tui_bold(bold);
    const int w = ttf_text_width_px(px, text);
    const int x0 = align & EPD_DRAW_ALIGN_CENTER ? x - w / 2 : align & EPD_DRAW_ALIGN_RIGHT ? x - w : x;
    pick_colors(x0, y, x0 + w, y + px);
    const int r = px >= tui_S(36) ? 3 : 2;
    if (s_outline)
        for (int dy = -r; dy <= r; dy += r)
            for (int dx = -r; dx <= r; dx += r)
                if (dx || dy) tui_text(x + dx, y + dy, px, text, align, s_halo, s_halo, false);
    tui_text(x, y, px, text, align, s_ink, s_halo, false);
    tui_bold(false);
}

// 带描边的分隔线。/ A divider with an outline.
static void float_line(int y) {
    const int w = tui_w();
    pick_colors(TUI_MARGIN, y - 2, w - TUI_MARGIN, y + 4);
    if (s_outline) tui_fill((EpdRect){TUI_MARGIN - 2, y - 2, w - 2 * TUI_MARGIN + 4, 6}, s_halo);
    tui_fill((EpdRect){TUI_MARGIN, y, w - 2 * TUI_MARGIN, 2}, s_ink);
}

static size_t u8_len(const char* s) {
    const unsigned char c = (unsigned char)*s;
    const size_t n = c < 0x80 ? 1 : (c & 0xE0) == 0xC0 ? 2 : (c & 0xF0) == 0xE0 ? 3 : 4;
    for (size_t i = 1; i < n; i++)
        if (!s[i]) return i;
    return n;
}

// 一行能放下多少字节（照 Treader tr_line_bytes）：遇换行停，一个字都放不下时至少放一个。/ How many bytes fit on one
// line (as Treader's tr_line_bytes): stop at a newline, and take at least one character.
static size_t line_bytes(const char* p, int px, int w) {
    size_t len = 0;
    int width = 0;
    while (p[len] && p[len] != '\n') {
        const size_t n = u8_len(p + len);
        char ch[5];
        memcpy(ch, p + len, n);
        ch[n] = 0;
        width += ttf_text_width_px(px, ch);
        if (width > w) break;
        len += n;
    }
    if (!len && *p && *p != '\n') len = u8_len(p);
    return len;
}

// 自动换行到至多 max 行，返回行数；draw 为假时只数行。/ Wrap into at most max lines and return the count; with draw
// false only count.
static int float_wrap(bool draw, int x, int y, int w, int px, int lh, const char* text, int max) {
    char line[160];
    int n = 0;
    for (const char* p = text; *p && n < max; n++) {
        size_t take = line_bytes(p, px, w);
        if (take >= sizeof(line)) take = sizeof(line) - 1;
        memcpy(line, p, take);
        line[take] = 0;
        p += take;
        while (*p == ' ' || *p == '\n') p++;
        if (draw) float_text(x, y + n * lh, px, line, EPD_DRAW_ALIGN_LEFT, false);
    }
    return n;
}

/* ---- 图元 / Primitives ---- */

// 照 epdiy 的画线和填三角形算法，只经 epd_draw_pixel / epd_fill_rect 落点，电脑上渲染测试也能用。/ The same line and
// filled-triangle algorithms as epdiy, plotting through epd_draw_pixel / epd_fill_rect only, so host render tests
// work too.
static void swap_int(int* a, int* b) {
    const int t = *a;
    *a = *b;
    *b = t;
}

static void hspan(int x, int y, int len, uint8_t c) {
    if (len > 0) epd_fill_rect((EpdRect){x, y, len, 1}, c, tui_fb());
}

static void draw_line(int x0, int y0, int x1, int y1, uint8_t c) {
    uint8_t* fb = tui_fb();
    if (x0 == x1) {
        if (y0 > y1) swap_int(&y0, &y1);
        epd_fill_rect((EpdRect){x0, y0, 1, y1 - y0 + 1}, c, fb);
        return;
    }
    if (y0 == y1) {
        if (x0 > x1) swap_int(&x0, &x1);
        hspan(x0, y0, x1 - x0 + 1, c);
        return;
    }
    const bool steep = abs(y1 - y0) > abs(x1 - x0);
    if (steep) {
        swap_int(&x0, &y0);
        swap_int(&x1, &y1);
    }
    if (x0 > x1) {
        swap_int(&x0, &x1);
        swap_int(&y0, &y1);
    }
    const int dx = x1 - x0, dy = abs(y1 - y0), ystep = y0 < y1 ? 1 : -1;
    int err = dx / 2;
    for (; x0 <= x1; x0++) {
        if (steep) epd_draw_pixel(y0, x0, c, fb);
        else epd_draw_pixel(x0, y0, c, fb);
        err -= dy;
        if (err < 0) {
            y0 += ystep;
            err += dx;
        }
    }
}

static void fill_triangle(int x0, int y0, int x1, int y1, int x2, int y2, uint8_t c) {
    if (y0 > y1) { swap_int(&y0, &y1); swap_int(&x0, &x1); }
    if (y1 > y2) { swap_int(&y2, &y1); swap_int(&x2, &x1); }
    if (y0 > y1) { swap_int(&y0, &y1); swap_int(&x0, &x1); }
    int a, b, y;
    if (y0 == y2) {
        a = b = x0;
        if (x1 < a) a = x1;
        else if (x1 > b) b = x1;
        if (x2 < a) a = x2;
        else if (x2 > b) b = x2;
        hspan(a, y0, b - a + 1, c);
        return;
    }
    const int dx01 = x1 - x0, dy01 = y1 - y0, dx02 = x2 - x0, dy02 = y2 - y0, dx12 = x2 - x1, dy12 = y2 - y1;
    int32_t sa = 0, sb = 0;
    const int last = y1 == y2 ? y1 : y1 - 1;
    for (y = y0; y <= last; y++) {
        a = x0 + sa / dy01;
        b = x0 + sb / dy02;
        sa += dx01;
        sb += dx02;
        if (a > b) swap_int(&a, &b);
        hspan(a, y, b - a + 1, c);
    }
    sa = (int32_t)dx12 * (y - y1);
    sb = (int32_t)dx02 * (y - y0);
    for (; y <= y2; y++) {
        a = x1 + sa / dy12;
        b = x0 + sb / dy02;
        sa += dx12;
        sb += dx02;
        if (a > b) swap_int(&a, &b);
        hspan(a, y, b - a + 1, c);
    }
}

static void draw_circle(int x0, int y0, int r, uint8_t c) {
    uint8_t* fb = tui_fb();
    int f = 1 - r, ddx = 1, ddy = -2 * r, x = 0, y = r;
    epd_draw_pixel(x0, y0 + r, c, fb);
    epd_draw_pixel(x0, y0 - r, c, fb);
    epd_draw_pixel(x0 + r, y0, c, fb);
    epd_draw_pixel(x0 - r, y0, c, fb);
    while (x < y) {
        if (f >= 0) {
            y--;
            ddy += 2;
            f += ddy;
        }
        x++;
        ddx += 2;
        f += ddx;
        epd_draw_pixel(x0 + x, y0 + y, c, fb);
        epd_draw_pixel(x0 - x, y0 + y, c, fb);
        epd_draw_pixel(x0 + x, y0 - y, c, fb);
        epd_draw_pixel(x0 - x, y0 - y, c, fb);
        epd_draw_pixel(x0 + y, y0 + x, c, fb);
        epd_draw_pixel(x0 - y, y0 + x, c, fb);
        epd_draw_pixel(x0 + y, y0 - x, c, fb);
        epd_draw_pixel(x0 - y, y0 - x, c, fb);
    }
}

// 四角星（标题前的小装饰），带描边。/ A four-point star (the heading mark), outlined.
static void float_star(int cx, int cy, int r) {
    pick_colors(cx - r, cy - r, cx + r, cy + r);
    for (int pass = s_outline ? 0 : 1; pass < 2; pass++) {
        const uint8_t c = pass ? s_ink : s_halo;
        const int R = pass ? r : r + 2, w = pass ? r / 4 + 1 : r / 4 + 3;
        fill_triangle(cx - w, cy, cx + w, cy, cx, cy - R, c);
        fill_triangle(cx - w, cy, cx + w, cy, cx, cy + R, c);
        fill_triangle(cx, cy - w, cx, cy + w, cx - R, cy, c);
        fill_triangle(cx, cy - w, cx, cy + w, cx + R, cy, c);
    }
}

/* ---- 牌面 / Card face ---- */

// 逆位时牌面图形绕牌心转 180 度。/ For a reversed card the figure turns 180 degrees about the card center.
static bool s_flip;
static int s_fx, s_fy;

static void card_pt(int* x, int* y) {
    if (s_flip) { *x = 2 * s_fx - *x; *y = 2 * s_fy - *y; }
}

static void card_line(int x0, int y0, int x1, int y1, int t) {
    card_pt(&x0, &y0);
    card_pt(&x1, &y1);
    for (int i = -t / 2; i <= t / 2; i++) {
        if (x0 == x1) draw_line(x0 + i, y0, x1 + i, y1, TUI_BLACK);
        else draw_line(x0, y0 + i, x1, y1 + i, TUI_BLACK);
    }
}

static void card_tri(int x0, int y0, int x1, int y1, int x2, int y2) {
    card_pt(&x0, &y0);
    card_pt(&x1, &y1);
    card_pt(&x2, &y2);
    fill_triangle(x0, y0, x1, y1, x2, y2, TUI_BLACK);
}

static void card_ring(int x, int y, int r) {
    card_pt(&x, &y);
    draw_circle(x, y, r, TUI_BLACK);
    draw_circle(x, y, r - 1, TUI_BLACK);
}

// 牌组图案：大阿卡那画八角星，权杖、圣杯、宝剑、星币各画一个简笔图。/ The suit figure: an eight-point star for the
// major arcana, and a simple sketch each for Wands, Cups, Swords and Pentacles.
static void card_emblem(int cx, int cy, int s, int suit) {
    const int t = s / 12 + 1;
    switch (suit) {
    case 0:   // 权杖 / Wands
        card_line(cx, cy - s, cx, cy + s, t + 1);
        card_tri(cx, cy - s / 2, cx - s / 3, cy - s / 2 - s / 4, cx, cy - s / 2 - s / 8);
        card_tri(cx, cy - s / 6, cx + s / 3, cy - s / 6 - s / 4, cx, cy - s / 6 - s / 8);
        card_tri(cx, cy + s / 6, cx - s / 3, cy + s / 6 - s / 4, cx, cy + s / 6 - s / 8);
        break;
    case 1:   // 圣杯 / Cups
        card_tri(cx - s * 2 / 3, cy - s / 2, cx + s * 2 / 3, cy - s / 2, cx, cy + s / 4);
        card_line(cx, cy + s / 4, cx, cy + s * 3 / 4, t + 1);
        card_line(cx - s / 3, cy + s * 3 / 4, cx + s / 3, cy + s * 3 / 4, t + 1);
        break;
    case 2:   // 宝剑 / Swords
        card_line(cx, cy - s, cx, cy + s / 2, t + 1);
        card_line(cx - s / 2, cy + s / 2, cx + s / 2, cy + s / 2, t + 1);
        card_line(cx, cy + s / 2, cx, cy + s * 4 / 5, t + 2);
        card_tri(cx - t, cy - s, cx + t, cy - s, cx, cy - s - s / 5);
        break;
    case 3: {  // 星币 / Pentacles
        card_ring(cx, cy, s * 2 / 3);
        static const int P[5][2] = {{0, -100}, {95, -31}, {59, 81}, {-59, 81}, {-95, -31}};
        const int r = s / 2;
        for (int i = 0; i < 5; i++) {
            const int* a = P[i];
            const int* b = P[(i + 2) % 5];
            card_line(cx + a[0] * r / 100, cy + a[1] * r / 100, cx + b[0] * r / 100, cy + b[1] * r / 100, t);
        }
        break;
    }
    default:  // 大阿卡那 / Major arcana
        for (int i = 0; i < 2; i++) {
            const int d = i ? s * 7 / 10 : s;
            const int w = s / 6 + 1;
            if (!i) {
                card_tri(cx - w, cy, cx + w, cy, cx, cy - d);
                card_tri(cx - w, cy, cx + w, cy, cx, cy + d);
                card_tri(cx, cy - w, cx, cy + w, cx - d, cy);
                card_tri(cx, cy - w, cx, cy + w, cx + d, cy);
            } else {
                card_tri(cx - w, cy - w, cx + w, cy + w, cx - d, cy - d);
                card_tri(cx - w, cy - w, cx + w, cy + w, cx + d, cy + d);
                card_tri(cx - w, cy + w, cx + w, cy - w, cx - d, cy + d);
                card_tri(cx - w, cy + w, cx + w, cy - w, cx + d, cy - d);
            }
        }
        break;
    }
}

// 牌号：大阿卡那用罗马数字，小阿卡那用 ACE、2～10、PAGE、KNIGHT、QUEEN、KING。/ The card number: Roman numerals
// for the major arcana; ACE, 2-10, PAGE, KNIGHT, QUEEN, KING for the minor.
static const char* card_number(int index) {
    static const char* const ROMAN[22] = {"0", "I", "II", "III", "IV", "V", "VI", "VII", "VIII", "IX", "X", "XI",
                                          "XII", "XIII", "XIV", "XV", "XVI", "XVII", "XVIII", "XIX", "XX", "XXI"};
    static const char* const RANK[14] = {"ACE", "2", "3", "4", "5", "6", "7", "8", "9", "10",
                                         "PAGE", "KNIGHT", "QUEEN", "KING"};
    return index < 22 ? ROMAN[index] : RANK[(index - 22) % 14];
}

// 白底黑框的牌，牌号在上（逆位在下），中间是图案。/ A white card with a black frame, the number on top (at the
// bottom when reversed) and the figure in the middle.
static void draw_card(EpdRect r) {
    pick_colors(r.x, r.y, r.x + r.width, r.y + r.height);
    if (s_outline) tui_fill_round((EpdRect){r.x - 3, r.y - 3, r.width + 6, r.height + 6}, tui_S(14), s_halo);
    tui_stroke_round(r, tui_S(12), 1, TUI_BLACK, TUI_WHITE);
    const int in = tui_S(7);
    tui_stroke_round((EpdRect){r.x + in, r.y + in, r.width - 2 * in, r.height - 2 * in}, tui_S(7), 1, TUI_BLACK,
                     TUI_WHITE);
    const int px = tui_S(20);
    const int num_y = s_reversed ? r.y + r.height - tui_S(16) - px : r.y + tui_S(16);
    tui_bold(true);
    tui_text(r.x + r.width / 2, num_y, px, card_number(s_index), EPD_DRAW_ALIGN_CENTER, TUI_BLACK, TUI_WHITE, false);
    tui_bold(false);
    s_flip = s_reversed;
    s_fx = r.x + r.width / 2;
    s_fy = r.y + r.height / 2;
    const int suit = s_index < 22 ? -1 : (s_index - 22) / 14;
    card_emblem(s_fx, s_fy + (s_reversed ? -tui_S(8) : tui_S(8)), r.width * 3 / 10, suit);
    s_flip = false;
}

/* ---- 排版 / Layout ---- */

// 先排版算出总高，底部分隔线贴着 bottom_y 往上放。/ Lay out first for the total height, then stack up from the
// bottom divider at bottom_y.
void tos_ui_draw_tarot(int bottom_y) {
    if (!s_have) return;
    const tarot_card_t* c = &CARDS[s_index];
    const int side = s_reversed ? 1 : 0;
    const int W = tui_w();
    const int text_w = W - 2 * TUI_MARGIN;
    const int body_px = tui_S(30), body_lh = tui_S(42), label_px = tui_S(24);
    const int msg_lines = float_wrap(false, 0, 0, text_w, body_px, body_lh, T(c->message[side]), 2);
    const int adv_lines = float_wrap(false, 0, 0, text_w, body_px, body_lh, T(c->advice[side]), 2);
    const int card_w = tui_S(124), card_h = tui_S(200);
    const int height = tui_S(72) + card_h + tui_S(34) + tui_S(36) + msg_lines * body_lh + tui_S(18) + tui_S(36) +
                       adv_lines * body_lh + tui_S(26);
    const int top = bottom_y - height;

    float_line(top);
    int y = top + tui_S(26);
    float_star(TUI_MARGIN + tui_S(10), y + tui_S(14), tui_S(11));
    float_text(TUI_MARGIN + tui_S(30), y, tui_S(26), T("今日塔罗"), EPD_DRAW_ALIGN_LEFT, true);
    y = top + tui_S(72);

    draw_card((EpdRect){TUI_MARGIN, y, card_w, card_h});
    const int tx = TUI_MARGIN + card_w + tui_S(28), tw = W - TUI_MARGIN - tx;
    char line[96], fitted[128];
    snprintf(line, sizeof(line), "%s", c->name_en);
    for (char* p = line; *p; p++)
        if (*p >= 'a' && *p <= 'z') *p = (char)(*p - 'a' + 'A');
    tui_bold(true);
    const char* s = tui_fit(line, tui_S(36), tw, fitted, sizeof(fitted));
    tui_bold(false);
    float_text(tx, y + tui_S(30), tui_S(36), s, EPD_DRAW_ALIGN_LEFT, true);
    // 名字（换成当前语言后）和英文名一样时只写正逆位。/ When the name (in the current language) equals the English
    // one, only the side.
    const char* pos = s_reversed ? T("逆位") : T("正位");
    const char* name = T(c->name);
    if (strcasecmp(name, c->name_en)) snprintf(line, sizeof(line), "%s · %s", name, pos);
    else snprintf(line, sizeof(line), "%s", pos);
    float_text(tx, y + tui_S(88), tui_S(30), tui_fit(line, tui_S(30), tw, fitted, sizeof(fitted)), EPD_DRAW_ALIGN_LEFT,
               false);
    float_text(tx, y + card_h - tui_S(34), tui_S(22), tui_fit(c->keywords[side], tui_S(22), tw, fitted, sizeof(fitted)),
               EPD_DRAW_ALIGN_LEFT, false);
    y += card_h + tui_S(34);

    float_text(TUI_MARGIN, y, label_px, T("今日讯息"), EPD_DRAW_ALIGN_LEFT, true);
    y += tui_S(36);
    float_wrap(true, TUI_MARGIN, y, text_w, body_px, body_lh, T(c->message[side]), 2);
    y += msg_lines * body_lh + tui_S(18);
    float_text(TUI_MARGIN, y, label_px, T("今日建议"), EPD_DRAW_ALIGN_LEFT, true);
    y += tui_S(36);
    float_wrap(true, TUI_MARGIN, y, text_w, body_px, body_lh, T(c->advice[side]), 2);

    float_line(bottom_y);
}

/* ---- 桌面横条 / Launcher strip ---- */

uint32_t tos_ui_tarot_key(void) { return s_have ? s_key : 0; }

// 一条约 120 高：小牌面（白底黑框、牌号、图案）在左，右边上一行“今日塔罗”和粗体牌名、正逆位，右上角日期，下一行
// 今日讯息。白底、浅灰细框、字全是黑的（浅灰底上的小字在屏上看不清），只画不响应点按。/ About 120 tall: a small card
// face (white with a black frame, number and figure) on the left; on the right "今日塔罗" with the bold name and side
// on top, the date at the top right, and today's message below. White inside a light gray hairline frame with all
// text black (small type on light gray was hard to read on the panel); drawn only, it takes no taps.
void tos_ui_draw_tarot_strip(EpdRect r) {
    if (!s_have) return;
    const uint8_t BG = TUI_WHITE;
    const tarot_card_t* c = &CARDS[s_index];
    const int side = s_reversed ? 1 : 0;
    tui_stroke_round(r, tui_S(24), 2, TUI_LINE, BG);

    // 小牌面 / The small card face
    const int ch = r.height - tui_S(32), cw = ch * 62 / 100;
    const EpdRect card = {r.x + tui_S(20), r.y + (r.height - ch) / 2, cw, ch};
    tui_stroke_round(card, tui_S(8), 2, TUI_BLACK, TUI_WHITE);
    const int in = tui_S(5);
    tui_stroke_round((EpdRect){card.x + in, card.y + in, cw - 2 * in, ch - 2 * in}, tui_S(5), 1, TUI_BLACK, TUI_WHITE);
    const int npx = tui_S(14);
    tui_bold(true);
    tui_text(card.x + cw / 2, s_reversed ? card.y + ch - tui_S(10) - npx : card.y + tui_S(10), npx,
             card_number(s_index), EPD_DRAW_ALIGN_CENTER, TUI_BLACK, TUI_WHITE, false);
    tui_bold(false);
    s_flip = s_reversed;
    s_fx = card.x + cw / 2;
    s_fy = card.y + ch / 2;
    const int suit = s_index < 22 ? -1 : (s_index - 22) / 14;
    card_emblem(s_fx, s_fy + (s_reversed ? -tui_S(6) : tui_S(6)), cw * 3 / 10, suit);
    s_flip = false;

    // 文字 / Text
    const int tx = card.x + cw + tui_S(22), right = r.x + r.width - tui_S(22);
    char line[96], fitted[160];
    const int lpx = tui_S(24), npx2 = tui_S(30), mpx = tui_S(28);
    const int y1 = r.y + tui_S(20), y2 = r.y + r.height - tui_S(20) - mpx - tui_S(4);
    // 右上角日期：没对过时就不写。/ The date at the top right, left out when the clock is not set.
    int date_w = 0;
    const time_t now = time(NULL);
    if (now > TIME_VALID_AFTER) {
        struct tm tm;
        localtime_r(&now, &tm);
        static const char* const WD[7] = {N_("周日"), N_("周一"), N_("周二"), N_("周三"), N_("周四"), N_("周五"), N_("周六")};
        snprintf(line, sizeof(line), T("%d月%d日 %s"), tm.tm_mon + 1, tm.tm_mday, T(WD[tm.tm_wday]));
        tui_text(right, y1 + (npx2 - lpx) / 2, lpx, line, EPD_DRAW_ALIGN_RIGHT, TUI_BLACK, BG, false);
        date_w = ttf_text_width_px(lpx, line) + tui_S(16);
    }
    tui_bold(true);
    tui_text(tx, y1 + (npx2 - lpx) / 2, lpx, T("今日塔罗"), EPD_DRAW_ALIGN_LEFT, TUI_BLACK, BG, false);
    tui_bold(false);
    const int nx = tx + ttf_text_width_px(lpx, T("今日塔罗")) + tui_S(14);
    // 这一条上面没有英文大标题，名字总要写（英文系统下就是英文名）。/ This strip has no English title above it, so
    // the name is always shown (the English name on an English system).
    snprintf(line, sizeof(line), "%s · %s", T(c->name), s_reversed ? T("逆位") : T("正位"));
    tui_bold(true);
    tui_text(nx, y1, npx2, tui_fit(line, npx2, right - date_w - nx, fitted, sizeof(fitted)), EPD_DRAW_ALIGN_LEFT,
             TUI_BLACK, BG, false);
    tui_bold(false);
    tui_text(tx, y2, mpx, tui_fit(T(c->message[side]), mpx, right - tx, fitted, sizeof(fitted)), EPD_DRAW_ALIGN_LEFT,
             TUI_BLACK, BG, false);
}
