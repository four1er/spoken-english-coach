// Original sample dialogues written for this app. No TED transcript text is bundled.
const dialogues = [
  { id: "easy-morning", level: "Easy", title: "How To Start A Good Morning", topic: "Daily life", sentences: [
    ["Good morning. Did you sleep well last night?", "早上好。你昨晚睡得好吗？"],
    ["I slept very well, thanks. I feel full of energy today.", "我睡得很好，谢谢。今天感觉精力充沛。"],
    ["I usually make a cup of coffee before I check my phone.", "我通常先冲一杯咖啡，再看手机。"],
    ["A short walk in the morning helps me think clearly.", "早上散一小会儿步，能帮我思路清晰。"],
    ["What is the first thing on your list today?", "你今天清单上的第一件事是什么？"],
    ["I need to finish a report before ten o'clock.", "我需要在十点之前完成一份报告。"],
    ["Let us start with the hardest task while we are fresh.", "趁现在状态好，先做最难的任务吧。"],
    ["That sounds like a plan. Let us get to work.", "听起来不错。我们开始干活吧。"]
  ]},
  { id: "easy-coffee", level: "Easy", title: "Ordering Coffee Like A Local", topic: "Daily life", sentences: [
    ["Hi, could I get a medium latte, please?", "你好，请给我一杯中杯拿铁。"],
    ["Sure. Would you like it hot or iced?", "好的。您要热的还是冰的？"],
    ["Iced, please, with a little less sugar.", "冰的，少放一点糖。"],
    ["Do you want anything to eat with that?", "您还要搭配点吃的吗？"],
    ["A croissant sounds great. Is it fresh today?", "可颂不错。它是今天新鲜出炉的吗？"],
    ["Yes, it came out of the oven ten minutes ago.", "是的，十分钟前刚出炉。"],
    ["Perfect. I will pay by card.", "太好了。我刷卡付款。"],
    ["Here is your receipt. Your drink will be ready soon.", "这是您的收据。饮品马上就好。"]
  ]},
  { id: "easy-habits", level: "Easy", title: "How To Build A Small Habit", topic: "Daily life", sentences: [
    ["I want to read English every day, but I always give up.", "我想每天读英语，但总是半途而废。"],
    ["Start smaller. Read just one page after breakfast.", "从更小的目标开始。早餐后只读一页。"],
    ["One page feels too easy. Will it really help?", "一页感觉太容易了。真的有用吗？"],
    ["Small steps done daily beat big plans done once.", "每天一小步，胜过一次大计划。"],
    ["I will put the book next to my coffee cup.", "我把书放在咖啡杯旁边。"],
    ["Good idea. Make the habit easy to remember.", "好主意。让这个习惯容易被想起。"],
    ["After a month, I can slowly read more pages.", "一个月后，我可以慢慢多读几页。"],
    ["Exactly. Consistency matters more than intensity.", "没错。坚持比强度更重要。"]
  ]},
  { id: "medium-interview", level: "Medium", title: "Tell Me About Your Work", topic: "Interview", sentences: [
    ["Could you walk me through your recent work experience?", "能介绍一下你最近的工作经历吗？"],
    ["I have been building infrastructure for large language models.", "我一直在做大语言模型的基础设施。"],
    ["My team focused on making inference faster and more reliable.", "我们团队专注于让推理更快、更可靠。"],
    ["We rebuilt the scheduling layer from scratch last year.", "去年我们从零重建了调度层。"],
    ["What was the hardest problem you had to solve?", "你遇到过最难的问题是什么？"],
    ["Balancing latency and throughput under heavy traffic was tricky.", "在高流量下平衡延迟和吞吐量很棘手。"],
    ["We measured everything before we changed anything.", "我们先把一切都测清楚，再动手改。"],
    ["That approach saved us from several bad decisions.", "这个方法让我们避开了好几次错误决策。"]
  ]},
  { id: "medium-meeting", level: "Medium", title: "Running A Short Team Meeting", topic: "Work", sentences: [
    ["Thanks everyone for joining on such short notice.", "感谢大家在这么短的时间内来参加会议。"],
    ["Let us keep this meeting to thirty minutes.", "我们把会议控制在三十分钟内。"],
    ["First, a quick update on the release schedule.", "首先，快速同步一下发布时间表。"],
    ["We are on track, but the testing phase needs two more days.", "进度正常，但测试阶段还需要两天。"],
    ["Does anyone see a risk we have not covered yet?", "有人看到我们还没覆盖到的风险吗？"],
    ["The new API might break older clients if we rush it.", "如果赶进度，新接口可能会影响旧客户端。"],
    ["Good point. Let us add a compatibility check this week.", "说得好。本周加一个兼容性检查。"],
    ["I will send a summary with action items after this call.", "会后我会发一份带行动项的总结。"]
  ]},
  { id: "medium-travel", level: "Medium", title: "A Weekend Trip To The Coast", topic: "Travel", sentences: [
    ["We are thinking about driving to the coast this weekend.", "我们打算这个周末开车去海边。"],
    ["The weather forecast says it will be sunny on Saturday.", "天气预报说周六是晴天。"],
    ["We should leave early to avoid the traffic on the highway.", "我们应该早点出发，避开高速拥堵。"],
    ["I found a small hotel near the beach with great reviews.", "我在海滩附近找到一家评价很好的小酒店。"],
    ["Do they serve breakfast, or should we find a cafe nearby?", "他们提供早餐吗，还是我们去附近找咖啡馆？"],
    ["Breakfast is included, and the coffee is supposed to be excellent.", "含早餐，而且据说咖啡很棒。"],
    ["Let us book it before the rooms sell out.", "趁房间还没订完，我们订了吧。"],
    ["Done. I will pack the car on Friday night.", "订好了。周五晚上我来收拾车。"]
  ]},
  { id: "hard-systems", level: "Hard", title: "Why Latency Budgets Matter", topic: "Tech", sentences: [
    ["Every millisecond you spend in the serving path compounds under load.", "服务链路里花的每一毫秒，在高负载下都会被放大。"],
    ["A latency budget forces each component to justify its cost.", "延迟预算迫使每个组件证明自己的开销是值得的。"],
    ["Without one, small inefficiencies quietly accumulate into outages.", "没有预算，小的低效会悄悄累积成故障。"],
    ["The trick is measuring tail latency, not just the average.", "关键是测尾部延迟，而不只是平均值。"],
    ["Averages hide the requests that your users actually remember.", "平均值会掩盖那些用户真正记住的慢请求。"],
    ["We instrumented every stage before optimizing any of them.", "我们在优化任何阶段之前，先给每个阶段都加了埋点。"],
    ["Surprisingly, serialization cost more than the model itself.", "出乎意料的是，序列化比模型本身还贵。"],
    ["That is why profiling beats intuition almost every time.", "这就是为什么性能分析几乎总是胜过直觉。"]
  ]},
  { id: "hard-negotiation", level: "Hard", title: "Negotiating Without Burning Bridges", topic: "Work", sentences: [
    ["The goal of a negotiation is not to win, but to reach an agreement both sides can live with.", "谈判的目标不是赢，而是达成双方都能接受的协议。"],
    ["Start by understanding what the other side actually cares about.", "先搞清楚对方真正在意的是什么。"],
    ["Often the stated position hides a simpler underlying interest.", "表面的立场之下，往往藏着更简单的真实诉求。"],
    ["Trading concessions beats splitting the difference every time.", "交换让步，永远比简单地各退一步更划算。"],
    ["Silence, used well, is one of the strongest tools you have.", "用得好的沉默，是你最有力的工具之一。"],
    ["Never accept the first offer just to end the discomfort.", "不要为了结束不适感就接受第一个报价。"],
    ["Write down the terms while everyone still remembers them the same way.", "趁大家记忆一致时，把条款写下来。"],
    ["A deal that feels fair is a deal that actually gets done.", "感觉公平的交易，才是真正能落地的交易。"]
  ]},
  { id: "hard-creativity", level: "Hard", title: "Creativity Is A Practice", topic: "Ideas", sentences: [
    ["Creativity is less about sudden inspiration and more about daily practice.", "创造力与其说是灵光一现，不如说是日常练习。"],
    ["The people we call original simply produce more attempts than everyone else.", "我们称之为有原创力的人，只是尝试的次数比别人多。"],
    ["Most of those attempts fail, and that is precisely the point.", "大多数尝试都会失败，而这恰恰是关键所在。"],
    ["Failure gives you information that success never will.", "失败给你的信息，是成功永远给不了的。"],
    ["Constraints, counterintuitively, often make the work better.", "反直觉的是，限制往往让作品更好。"],
    ["A blank page with no rules is the hardest brief of all.", "毫无规则的空白页，是最难的命题。"],
    ["So set a small constraint, ship something imperfect, and iterate.", "所以设一个小限制，先交付不完美的版本，再迭代。"],
    ["Over time, that loop is what people mistake for talent.", "久而久之，这个循环会被人们误认为是天赋。"]
  ]}
].map(d => ({ ...d, source: "original", sentences: d.sentences.map(([en, zh]) => ({ en, zh })) }));

// Curated TED catalog: metadata only (title / speaker / topic). No transcript or audio.
// Links go to TED's talks index; find the talk there and import your own transcript locally.
const tedCatalog = [
  { title: "Do schools kill creativity?", speaker: "Sir Ken Robinson", topic: "Education / creativity", level: "Medium", url: "https://www.ted.com/talks" },
  { title: "Your body language may shape who you are", speaker: "Amy Cuddy", topic: "Confidence / body language", level: "Medium", url: "https://www.ted.com/talks" },
  { title: "How great leaders inspire action", speaker: "Simon Sinek", topic: "Leadership", level: "Medium", url: "https://www.ted.com/talks" },
  { title: "The power of vulnerability", speaker: "Brené Brown", topic: "Connection / psychology", level: "Hard", url: "https://www.ted.com/talks" },
  { title: "Grit: The power of passion and perseverance", speaker: "Angela Lee Duckworth", topic: "Perseverance", level: "Easy", url: "https://www.ted.com/talks" },
  { title: "Inside the mind of a master procrastinator", speaker: "Tim Urban", topic: "Procrastination / humor", level: "Hard", url: "https://www.ted.com/talks" }
];

module.exports = { dialogues, tedCatalog };
