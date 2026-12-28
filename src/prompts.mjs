// Natural micro-task prompts: never contain hi/hello/ping/health/test keywords.
// Every prompt asks for a tiny natural-language answer (few tokens) with randomized parameters.

const pick = (arr, rand = Math.random) => arr[Math.floor(rand() * arr.length)];

const NUM_A = () => 11 + Math.floor(Math.random() * 40);
const NUM_B = () => 3 + Math.floor(Math.random() * 15);
const NUM_C = () => 7 + Math.floor(Math.random() * 20);

const FRUITS = ["苹果", "香蕉", "橙子", "草莓", "葡萄", "芒果", "西瓜", "樱桃", "桃子", "柠檬", "蓝莓", "菠萝"];
const COLORS = ["天蓝", "薄荷绿", "奶油黄", "珊瑚粉", "薰衣草紫", "砖红", "橄榄绿", "琥珀橙", "雾霾蓝", "象牙白"];
const ANIMALS = ["猫", "柴犬", "柯基", "兔子", "熊猫", "企鹅", "松鼠", "海豚", "浣熊", "仓鼠"];
const PLACES = ["海边小镇", "山间民宿", "老街区", "湖边咖啡馆", "森林木屋", "山顶营地", "江南古镇", "夜市街角"];
const FOODS = ["番茄炒蛋", "牛肉面", "小笼包", "火锅", "寿司", "披萨", "麻婆豆腐", "饺子", "螺蛳粉", "咖喱饭", "煎饼果子", "芒果糯米饭"];
const WORDS = ["晚风", "月光", "海浪", "落叶", "晨雾", "云朵", "灯火", "雨滴", "微光", "远山", "星河", "旧信"];
const TITLES = ["周末大扫除", "深夜食堂", "第一次露营", "雨天的书店", "老街的早餐摊", "夏天的第一口冰西瓜", "阳台上的晚霞"];
const ABBREV = ["CPU", "GPU", "HTTP", "RAM", "URL", "USB", "Wi-Fi", "PDF", "NAS", "SSH", "SSD", "API"];

export function nextPrompt(customTemplates) {
  if (Array.isArray(customTemplates) && customTemplates.length > 0) {
    const tpl = pick(customTemplates);
    return tpl
      .replaceAll("{a}", String(NUM_A()))
      .replaceAll("{b}", String(NUM_B()))
      .replaceAll("{c}", String(NUM_C()));
  }

  const generators = [
    () => `计算 ${NUM_A()} 乘 ${NUM_B()} 再加 ${NUM_C()}，只写结果数字`,
    () => `用三个字形容${pick(COLORS)}给人的感觉`,
    () => `给「${pick(TITLES)}」起两个更有意思的短标题`,
    () => `${pick(FOODS)}里最不能少的一种配菜是什么？一个词回答`,
    () => `把「${pick(WORDS)}轻轻落在窗前」改得更俏皮一点，一句话`,
    () => `看到「${pick(ANIMALS)}」你会联想到什么水果？只写一个`,
    () => `用不超过十个字描述${pick(PLACES)}傍晚的画面`,
    () => `${pick(COLORS)}和白色搭配，更像春天还是冬天？只回答季节`,
    () => `猜一个谜语：「${pick(["头戴红帽子，身穿白袍子，走路摆架子，说话伸脖子", "两把剪刀八条腿，横着走路吐泡泡", "圆圆像个球，浑身刺儿稠，碰它扎破手"])}」，打一动物`,
    () => `${pick(ABBREV)} 最常见的两个字母缩写全称不用写，直接说它中文里一般叫什么`,
    () => `数字 ${NUM_A() * NUM_B()} 除以 ${NUM_B()} 等于几？只写数字`,
    () => `用「${pick(FRUITS)}」「${pick(COLORS)}」造一个十字以内的短句`,
    () => `英文单词 ${pick(["morning", "coffee", "window", "garden", "river", "silent", "golden", "breeze"])} 的中文意思是？两个字或三个字`,
    () => `如果想在${pick(FOODS)}里加点清爽口感，你推荐加${pick(["黄瓜丝", "柠檬汁", "薄荷叶", "香菜", "花生碎"])}还是其他？只回你推荐的那一个`,
    () => `${pick(WORDS)}用叠词怎么念更可爱？`,
    () => `把数字 ${NUM_A() * NUM_C()} 换成中文大写数字的前两位`,
    () => `一句不超过十五字的${pick(["早安", "晚安", "加油", "吃饭啦", "周末愉快"])}文案`,
    () => `颜色「${pick(COLORS)}」偏暖色还是偏冷色？只回答两个字`,
    () => `用一句话说明为什么${pick(["猫喜欢纸箱", "天空是蓝的", "泡面要等三分钟", "雨后有泥土味"])}（不超过15个字）`,
    () => `${pick(ANIMALS)}在十二生肖里吗？只回答「在」或「不在」`,
  ];

  return pick(generators)();
}

export function isReasoningModel(modelId, meta = {}) {
  if (meta.reasoning === true) return true;
  return /o1|o3|o4|r1|thinking|reasoning|deepseek-r|qwq|grok-.*think|sonnet-4.*think/i.test(String(modelId || ""));
}
