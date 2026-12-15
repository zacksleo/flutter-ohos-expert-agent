/**
 * Pigeon 协议（BasicMessageChannel + StandardMessageCodec）的鸿蒙侧生成
 *
 * ════════════════════════════════════════════════════════════
 * 为什么 Pigeon 不能套 MethodChannel 模板
 * ════════════════════════════════════════════════════════════
 * 三个结构性差异，每一个都足以让"编译通过、真机不可用"：
 *
 *   ① **每方法一个通道**，不是每类一个通道。
 *      MethodChannel：`com.foo/bar` 一个通道，靠 `call.method` 分支。
 *      Pigeon        ：`dev.flutter.pigeon.<pkg>.<Class>.<method>` 每方法独立。
 *      ⇒ 套 MethodChannel 模板会生成一个通道 + N 个 if 分支，
 *        而 Dart 侧在另外 N 个通道上 send，**全部无人接听** → 首个调用挂到超时。
 *
 *   ② **注册的是 MessageHandler，不是 MethodCallHandler**。
 *      ArkTS 侧签名是 `onMessage(message: Any, reply: Reply<Any>): void`，
 *      不是 `onMethodCall(call: MethodCall, result: MethodResult): void`。
 *      ⇒ 类型对不上，hvigor 阶段就编译失败（这一条至少还会红）。
 *
 *   ③ **回包是 List，不是「直接给值」**。
 *      成功：`[value]`；失败：`[code, message, details]`（长度 > 1 即按异常解）。
 *      ⇒ 回 `value` 本身，Dart 侧 `replyList.length > 1` 判断会走错分支，
 *        或 `replyList is List` 失败 → 抛 `channel-error`。
 *
 * ════════════════════════════════════════════════════════════
 * 一手依据（本机逐字核对）
 * ════════════════════════════════════════════════════════════
 * · Dart 侧（pub-cache/image_picker_android-0.8.13+25/lib/src/messages.g.dart）：
 *     L532  `final pigeonVar_channelName = 'dev.flutter.pigeon.image_picker_android.ImagePickerApi.pickImages$pigeonVar_messageChannelSuffix';`
 *     L534  `final pigeonVar_channel = BasicMessageChannel<Object?>(...)`
 *     L539  `pigeonVar_channel.send(<Object?>[source, options, generalOptions])`   ← 参数是 List
 *     L617  `pigeonVar_channel.send(null)`                                        ← 无参方法发 null
 *     L15-42 `_extractReplyValueOrThrow`：replyList==null → channel-error；
 *            replyList.length>1 → PlatformException(replyList[0], replyList[1], replyList[2])
 *   ⇒ 通道名即方法名载体，Pigeon **没有** invokeMethod 调用点。
 *
 * · ArkTS 侧（解包 flutter.har → /tmp/harx/package）：
 *     src/main/ets/plugin/common/BasicMessageChannel.ets
 *        `constructor(messenger: BinaryMessenger, name: string, codec: MessageCodec<T>)`
 *        `setMessageHandler(handler: MessageHandler<T> | null): void`
 *        `interface MessageHandler<T> { onMessage(message: T, reply: Reply<T>): void }`
 *        `interface Reply<T> { reply: (reply: T) => void }`
 *     src/main/ets/plugin/common/StandardMessageCodec.ets
 *        `static INSTANCE = new StandardMessageCodec()`
 *        LIST 解码成 `Array<Any>`；MAP 解码成 `Map<Any, Any>`
 *        ⇒ **没有自定义类型**，所以 Pigeon 生成的结构体在 ArkTS 侧只能是 Map，
 *          不能声明成自定义 class（那不是 Pigeon 线格式能表达的东西）。
 *     package/index.ets 导出 `BasicMessageChannel`、`Reply`、`StandardMessageCodec`、`Any`。
 *
 * · 注册表（flutter_plugins.dart `_writeOhosPluginRegistrant`）：
 *     只取 `_filterMethodChannelPlugins` → `hasMethodChannel()` → `pluginClass != null`。
 *   ⇒ Pigeon 插件**必须**写 pluginClass（与 MethodChannel 相同），har 骨架也相同；
 *     只有 .ets 的**内容**不同。这是 Pigeon 与 FFI 的根本区别：
 *     FFI 换的是整套文件布局，Pigeon 换的只是渠道实现。
 */

/** Pigeon 通道名前缀（唯一判据，不看包名、不看有没有 BasicMessageChannel）。 */
export const PIGEON_PREFIX = 'dev.flutter.pigeon.';

/** 判是否 Pigeon 通道。 */
export function isPigeonChannel(name) {
  return typeof name === 'string' && name.startsWith(PIGEON_PREFIX);
}

/**
 * 解析 Pigeon 通道名 → { pkg, className, method, suffix }。
 *
 * 形态：`dev.flutter.pigeon.<pkg>.<ClassName>.<method>[<suffix>]`
 * suffix 来自 Dart 侧拼接的 `$pigeonVar_messageChannelSuffix`（测试注入用，运行时通常为空）。
 * 解析**保留 suffix 原样**：它是通道身份的一部分，丢掉就等于换成另一条通道。
 */
export function parsePigeonChannel(name, interpolatedSuffix = '') {
  if (!isPigeonChannel(name)) return null;
  const rest = String(name).slice(PIGEON_PREFIX.length);
  const parts = rest.split('.');
  if (parts.length < 3) {
    // 段数不够（如 dev.flutter.pigeon.Foo），判不出来就如实返回 null，不许瞎切
    return null;
  }
  const [pkg] = parts;
  const className = parts[parts.length - 2];
  const method = parts[parts.length - 1];
  const middle = parts.slice(1, parts.length - 2);
  return {
    pkg,
    className,
    method,
    namespace: middle.join('.'),
    // ★ suffix 是通道身份的一部分：Dart 侧把 `.$messageChannelSuffix` 拼在末尾，
    //   宿主传了非空 suffix 时（Pigeon 用它做多实例隔离，测试也用它），
    //   `foo.bar` 与 `foo.bar.testsuffix` 是**两条不同的通道**。
    //   这里保留原样，由生成侧决定怎么用；不要在解析阶段丢掉。
    suffix: String(interpolatedSuffix ?? ''),
    full: name,
    // ★★ 这里**不**拼出"完整通道名"，因为拼不出来：
    //   Dart 侧写的是 `'...openFile$pigeonVar_messageChannelSuffix'`，
    //   而 pigeonVar_messageChannelSuffix 的值是
    //       messageChannelSuffix.isNotEmpty ? '.$messageChannelSuffix' : ''
    //   —— 由宿主 new FileSelectorApi(messageChannelSuffix: 'x') 时**运行时**决定。
    //   静态解析只能知道"带插值"，不可能知道值。
    //
    //   所以只如实标记：suffixInterpolated = 该通道名含运行时插值。
    //   生成侧据此**显式告警**（而不是静默拼一个空串假装对上了），
    //   因为宿主真传了非空 suffix 时，鸿蒙侧注册的名字会对不上，
    //   表现为 Dart 侧 Future 永远 pending —— 没有任何报错，是最难查的一类。
    suffixInterpolated: String(interpolatedSuffix ?? '') !== '',
  };
}

/**
 * 把 surface.channels 里的 Pigeon 通道聚合成「每个 API 类一组方法」。
 *
 * ★ Pigeon 的方法名**不在** invokeMethod 调用里，只存在于通道名的末段。
 *   这就是现有 gen_bridge 对 Pigeon 包生成 0 条方法映射的根因
 *   （C10 那条断言正是为它加的）。这里从通道名反推，是唯一正确来源。
 */
export function groupPigeonChannels(channels = []) {
  const byClass = new Map();
  const unknown = [];
  for (const c of channels) {
    const name = c?.name ?? c?.channel ?? '';
    // ★ 把提取阶段记下的 `$插值` 后缀传进去（gen_bridge 的 extractSurface 放在
    //   c.dartInterpolatedSuffix）。不传的话 suffix 永远被判成空，
    //   "该通道带运行时插值"这个**事实**就丢了，后面也就无从告警。
    const p = parsePigeonChannel(name, c?.dartInterpolatedSuffix ?? '');
    if (!p) { if (isPigeonChannel(name)) unknown.push(name); continue; }
    const key = `${p.pkg}.${p.namespace ? `${p.namespace}.` : ''}${p.className}`;
    if (!byClass.has(key)) {
      byClass.set(key, { key, pkg: p.pkg, className: p.className, namespace: p.namespace, methods: [] });
    }
    const entry = byClass.get(key);
    if (!entry.methods.some((m) => m.method === p.method)) {
      entry.methods.push({
        method: p.method,
        channel: p.full,
        suffixInterpolated: p.suffixInterpolated,
        suffix: p.suffix,
      });
    }
  }
  for (const g of byClass.values()) g.methods.sort((a, b) => a.method.localeCompare(b.method));
  return { groups: [...byClass.values()], unknown };
}

/**
 * 只有显式标记为 Pigeon 的映射才允许进入无参 lambda。
 * MethodChannel 映射的 code 依赖 result/call，直接粘贴会生成 TS2304。
 */
export function isPigeonSafeMapping(mapping) {
  return mapping?.protocol === 'pigeon' || mapping?.pigeonSafe === true;
}

/**
 * 生成 Pigeon 的 ArkTS 插件类。
 *
 * 结构与 MethodChannel 版保持一致（FlutterPlugin + getUniqueClassName + attach/detach），
 * 差异只在**渠道注册方式**与**回包格式**两处 —— 这正是"换渠道不换骨架"的体现。
 */
export function renderPigeonPlugin(cfg) {
  const {
    pluginClass, moduleName, groups = [], mappings = [], packageName, needsAbility = false,
  } = cfg;

  const allMethods = allMethodsOf(groups).map((m, i) => {
    // 找到所属 group 以补 className / key（allMethodsOf 只摊平）
    const owner = groups.find((g) => (g.methods ?? []).includes(m));
    return { ...m, className: owner?.className ?? '', key: owner?.key ?? `g${i}` };
  });

  const fieldOf = (full) => `ch_${String(full).replace(/[^A-Za-z0-9_$]/g, '_').replace(/__+/g, '_')}`;
  const probe = (full) => String(full).slice(0, 48);

  const L = [];
  L.push('/*');
  L.push(' * 本文件由 flutter-ohos-expert/scripts/gen_bridge.mjs 生成（Pigeon 分支）。');
  L.push(` * 源包：${packageName}`);
  L.push(' * 协议：Pigeon —— 每方法一个 BasicMessageChannel + StandardMessageCodec。');
  L.push(' * 通道名：dev.flutter.pigeon.<pkg>.<Class>.<method>（逐字取自 Dart 侧 messages.g.dart）');
  L.push(' * 回包：成功 [value]；失败 [code, message, details]。不能回裸值。');
  L.push(' * 手改会在下次生成时被覆盖。');
  L.push(' */');
  L.push('');
  // ★ import 必须与"实际用到的名字"严格对齐 —— 这不是洁癖，是编译错误：
  //   `onAttachedToAbility(binding: AbilityPluginBinding)` 里 AbilityPluginBinding
  //   是**纯类型注解**，没有 import 就是 ArkTS 编译错误（TS2304 Cannot find name）。
  //   而 Gate 3 的 DevEco TS parser 语法校验**看不见**它（语法合法、语义非法），
  //   只会在 `hvigorw assembleHap` 时才炸。这与 P-49 是同一类失败模式。
  //
  // ★ 另一个方向：多余的 import 会让 ArkTS 告警（unused import），
  //   而告警在 CI 里常被当错误处理；更糟的是会掩盖"到底用了哪些能力"。
  //   所以不用固定清单，按 needsAbility 精确增删。
  const core = new Set(['Any', 'BasicMessageChannel', 'FlutterPlugin', 'FlutterPluginBinding',
    'MessageHandler', 'Reply', 'StandardMessageCodec']);
  const impls = ['FlutterPlugin'];
  if (needsAbility) {
    // 引擎识别 AbilityAware 走的是鸭子类型（ToolUtils.implementsInterface 用
    // Reflect.has(obj, "onAttachedToAbility")），不写 implements 也能被回调；
    // 但写上是**正确的官方向导**（FlutterPlugin.ets 注释：should implement
    // AbilityAware in addition to implementing FlutterPlugin），且让 ArkTS
    // 帮我们校验两个回调的签名，避免"方法名对、参数类型错"的静默不调用。
    core.add('AbilityAware');
    core.add('AbilityPluginBinding');
    impls.push('AbilityAware');
  }

  L.push(`import {\n  ${[...core].sort().join(',\n  ')},\n} from '@ohos/flutter_ohos';`);
  if (needsAbility) L.push(`import { common } from '@kit.AbilityKit';`);
  L.push('');

  // ── 回包工具：把 [value] / [code, message, details] 的线格式**只实现一次** ──
  L.push('/**');
  L.push(' * Pigeon 回包工具。');
  L.push(' * ★ 线格式（Dart 侧 messages.g.dart 的 _extractReplyValueOrThrow 逐字）：');
  L.push(' *     replyList == null        → PlatformException(code: "channel-error")');
  L.push(' *     replyList.length > 1     → PlatformException(replyList[0], replyList[1], replyList[2])');
  L.push(' *     否则取 replyList[0] 作为返回值');
  L.push(' *   所以成功必须回 **单元素数组**，失败必须回 **三元素数组**。');
  L.push(' *   回裸值 / 空数组 / 不回复，在 Dart 侧分别是 channel-error 或永远 pending。');
  L.push(' */');
  L.push('class PigeonReply {');
  L.push('  static ok(reply: Reply<Any>, value: Any): void {');
  L.push('    const list: Array<Any> = new Array<Any>(1);');
  L.push('    list[0] = value;');
  L.push('    reply.reply(list);');
  L.push('  }');
  L.push('');
  L.push('  static error(reply: Reply<Any>, code: string, message: string, details: Any): void {');
  L.push('    const list: Array<Any> = new Array<Any>(3);');
  L.push('    list[0] = code;');
  L.push('    list[1] = message;');
  L.push('    list[2] = details;');
  L.push('    reply.reply(list);');
  L.push('  }');
  L.push('}');
  L.push('');

  // ── 通用 handler：把"返回值 → [value]"和"抛错 → [code,message,details]"收口 ──
  L.push('/**');
  L.push(' * 把「取参数 → 算结果」的回调包成 Pigeon 的 MessageHandler。');
  L.push(' * ★ 必走 try/catch：onMessage 里未捕获的异常**不会**变成 PlatformException，');
  L.push(' *   只会被 BasicMessageChannel 内部 Log.e 后回一个空 reply —— 而空 reply 在 Dart 侧');
  L.push(' *   是 channel-error，错误信息全丢。所以这里必须自己转成三元素错误数组。');
  L.push(' * ★ 必须保证 reply 恰好被调用一次。漏调 = Dart 侧 Future 永远 pending（不是抛异常，是卡死）。');
  L.push(' */');
  L.push('class PigeonHandler implements MessageHandler<Any> {');
  L.push('  private readonly fn: (message: Any) => Any;');
  L.push('');
  L.push('  constructor(fn: (message: Any) => Any) {');
  L.push('    this.fn = fn;');
  L.push('  }');
  L.push('');
  L.push('  onMessage(message: Any, reply: Reply<Any>): void {');
  L.push('    try {');
  L.push('      PigeonReply.ok(reply, this.fn(message));');
  L.push('    } catch (e) {');
  // ★ 用字符串拼接而不是模板字面量：生成的是 ArkTS，反引号套在 JS 字符串里
  //   极易写坏（本文件第一版就因此语法错误），而且 ArkTS 对模板字面量的
  //   类型推断在某些 SDK 版本上更严格。拼接口径最不易出错。
  L.push("      PigeonReply.error(reply, 'PIGEON_ERROR', '' + e, null);");
  L.push('    }');
  L.push('  }');
  L.push('}');
  L.push('');

  // ── 插件类 ──
  L.push(`/** ${pluginClass} — 鸿蒙侧 Pigeon 实现（${allMethods.length} 个方法 / ${groups.length} 个 API 类） */`);
  L.push(`export default class ${pluginClass} implements ${impls.join(', ')} {`);
  for (const m of allMethods) {
    L.push(`  private ${fieldOf(m.channel)}: BasicMessageChannel<Any> | null = null;`);
  }
  if (needsAbility) L.push('  private abilityContext: common.UIAbilityContext | null = null;');
  L.push('');

  L.push('  getUniqueClassName(): string {');
  L.push('    // ★ 必须与 pubspec.yaml 的 flutter.plugin.platforms.ohos.pluginClass 逐字一致。');
  L.push("    //   Pigeon 插件走的是 methodChannel 注册路径（hasMethodChannel() === true），");
  L.push('    //   所以它和普通 MethodChannel 插件一样会进 GeneratedPluginRegistrant。');
  L.push(`    return '${pluginClass}';`);
  L.push('  }');
  L.push('');

  L.push('  onAttachedToEngine(binding: FlutterPluginBinding): void {');
  L.push('    // ★ 每方法独立一条通道。通道名必须与 Dart 侧逐字一致（含 suffix），');
  L.push('    //   写错一个字符 = 该方法的 Future 永远 pending，且没有任何报错。');

  // ★★ 运行时插值 suffix 的显式告警 —— 不静默假装对得上。
  //
  //   Dart 侧：'dev.flutter.pigeon.pkg.Cls.method$pigeonVar_messageChannelSuffix'
  //           其中 suffix 的值 = messageChannelSuffix.isNotEmpty ? '.$x' : ''
  //           由宿主 new Api(messageChannelSuffix: ...) 在**运行时**决定。
  //
  //   我们注册的是不带 suffix 的基础名。这在宿主用默认构造（suffix 为空）时**正确**，
  //   在宿主显式传了非空 suffix 时**必然对不上**，且现象是静默 pending。
  //   静态工具无法知道宿主会不会传，所以只能如实告知 —— 写在生成物里，
  //   让看到这段代码的人在接入时立刻意识到需要同步改这里。
  const interpolated = allMethods.filter((m) => m.suffixInterpolated);
  if (interpolated.length > 0) {
    L.push('    //');
    L.push('    // ⚠ 以下通道在 Dart 侧带运行时插值后缀（$pigeonVar_messageChannelSuffix）：');
    for (const m of interpolated) L.push(`    //     ${m.method}`);
    L.push('    //   这些名字由宿主 new Api(messageChannelSuffix: ...) 决定，静态不可知。');
    L.push("    //   这里按**默认空后缀**注册；若宿主显式传了非空 suffix，");
    L.push('    //   鸿蒙侧必须同步改成对应的带后缀名字，否则 Dart 侧 Future 永远 pending（无报错）。');
  }

  for (const m of allMethods) {
    const f = fieldOf(m.channel);
    L.push(`    this.${f} = new BasicMessageChannel<Any>(`);
    L.push(`      binding.getBinaryMessenger(),`);
    L.push(`      '${m.channel}',`);
    L.push('      StandardMessageCodec.INSTANCE,');
    L.push('    );');
    const mp = mappings.find((x) => (x.methodHint === m.method || x.method === m.method) && isPigeonSafeMapping(x)) ?? null;
    const bodyCode = mp ? (mp.code ?? null) : null;
    L.push(`    this.${f}.setMessageHandler(new PigeonHandler((message: Any): Any => {`);
    if (mp && mp.level !== 'L3' && bodyCode) {
      if (mp.level === 'L2') {
        L.push(`      // TODO(bridge): ${String(mp.todoReason ?? mp.note ?? '').split('\n')[0]}`);
      }
      for (const line of String(bodyCode).trimEnd().split('\n')) {
        L.push(line.trim() ? `      ${line.replace(/^\s{0,4}/, '')}` : '');
      }
    } else {
      // L3：抛可诊断错误 → 经 PigeonHandler 转成 [PIGEON_ERROR, message, null]
      const cap = mp?.anchorId ?? `${m.className}.${m.method}`;
      L.push(`      // L3 无映射：鸿蒙侧未找到对应能力（capability=${cap}）。`);
      L.push(`      // 故意抛错而不是返回 null：null 会被包成 [null]，Dart 侧看到的是"成功返回 null"，`);
      L.push(`      // 对非空返回类型的方法会在 Dart 侧抛 null-error，能力名彻底丢失。`);
      L.push(`      throw new Error('capability not migrated: ${cap}');`);
    }
    L.push('    }));');
  }
  L.push('  }');
  L.push('');

  L.push('  onDetachedFromEngine(binding: FlutterPluginBinding): void {');
  L.push('    // ★ 每条通道都必须 setMessageHandler(null)。');
  L.push('    //   漏解绑的后果不是"多处理一次"，而是引擎重建后旧 handler 仍挂在 messenger 上，');
  L.push('    //   热重载后同一通道有两个 handler，Pigeon 的 reply 会被调用两次 →');
  L.push('    //   Dart 侧抛 "Reply already submitted"。');
  for (const m of allMethods) {
    const f = fieldOf(m.channel);
    L.push(`    if (this.${f} != null) {`);
    L.push(`      this.${f}.setMessageHandler(null);`);
    L.push(`      this.${f} = null;`);
    L.push('    }');
  }
  L.push('  }');

  if (needsAbility) {
    L.push('');
    L.push('  onAttachedToAbility(binding: AbilityPluginBinding): void {');
    L.push('    this.abilityContext = binding.getAbility().context as common.UIAbilityContext;');
    L.push('  }');
    L.push('');
    L.push('  onDetachedFromAbility(): void {');
    L.push('    this.abilityContext = null;');
    L.push('  }');
  }

  L.push('}');
  L.push('');
  return L.join('\n');
}

/**
 * Pigeon 生成物的硬校验。每条对应一个真实失败模式。
 */
export function checkPigeonGenerated({
  ets = '', pluginClass = '', groups = [], pubspecText = '', mappings = [],
} = {}) {
  const checks = [];
  const failures = [];
  const push = (id, name, pass, detail) => {
    checks.push({ id, name, pass: !!pass, detail });
    if (!pass) failures.push(id);
  };
  const methodCount = groups.reduce((n, g) => n + g.methods.length, 0);

  // ★★ 所有"不许出现 XXX"的判据必须只看**可执行代码**，不能扫注释。
  //   这是被 V 系列断言踩过的坑：生成物注释里本来就会写
  //   "Pigeon 走 methodChannel 注册路径"、"不能套 MethodChannel 模板"，
  //   直接测全文会把这些提醒语当成违规证据，判出假阳性 —— 而且假阳性
  //   会诱使人去删掉那些**很有价值的**说明性注释。
  const codeOnly = (s) => s
    .split('\n')
    .map((l) => l.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/, ''))
    .join('\n');
  const code = codeOnly(ets);
  // P20 检查的是标识符引用，不是注释/字符串里恰好出现的文本。
  const executableOnly = code.replace(/(['"`])(?:\\.|(?!\1)[\s\S])*\1/g, '""');

  // P1 ★ 必须是 BasicMessageChannel，不是 MethodChannel
  const hasBasic = /new\s+BasicMessageChannel\s*</.test(code);
  const hasMethodChannel = /\bMethodChannel\b/.test(code);
  push('P1', '使用 BasicMessageChannel 且不出现 MethodChannel', hasBasic && !hasMethodChannel,
    `BasicMessageChannel=${hasBasic} MethodChannel=${hasMethodChannel}`);

  // P2 ★ 必须用 StandardMessageCodec（Pigeon 的线格式就是它）
  const hasCodec = /StandardMessageCodec\s*\.\s*INSTANCE/.test(code);
  push('P2', '使用 StandardMessageCodec.INSTANCE', hasCodec, hasCodec ? '已使用' : '未使用（自定义 codec 会与 Pigeon 不兼容）');

  // P3 ★ 负向：不得出现 onMethodCall（MethodChannel 的签名）
  const hasOnMethodCall = /onMethodCall\s*\(/.test(code);
  push('P3', '不出现 onMethodCall（负向：Pigeon 用 onMessage）', !hasOnMethodCall,
    hasOnMethodCall ? '出现了 onMethodCall，套错模板' : '未出现');

  // P4 onMessage 签名必须是 (message, reply)
  const onMsg = /onMessage\s*\(\s*message\s*:\s*Any\s*,\s*reply\s*:\s*Reply\s*</.test(code);
  push('P4', 'onMessage(message: Any, reply: Reply<Any>) 签名正确', onMsg, onMsg ? '签名正确' : '签名不符');

  // P5 ★★ 成功回包必须是单元素数组 —— 回裸值是 Pigeon 最典型的错
  const okList = /list\[0\]\s*=\s*value\s*;\s*\n\s*reply\.reply\(\s*list\s*\)/.test(code);
  const bareReply = /reply\.reply\(\s*value\s*\)/.test(code);
  push('P5', '成功回包为单元素数组 [value]，不回裸值（负向）', okList && !bareReply,
    `单元素数组=${okList} 裸值=${bareReply}`);

  // P6 失败回包必须是三元素 [code, message, details]
  const errOk = /list\[0\]\s*=\s*code\s*;[\s\S]{0,80}list\[1\]\s*=\s*message\s*;[\s\S]{0,80}list\[2\]\s*=\s*details\s*;/.test(code);
  push('P6', '失败回包为三元素 [code, message, details]', errOk, errOk ? '三元素' : '失败回包不是三元素');

  // P7 每个方法都要有自己的通道名（数量对得上）
  const chanNames = code.match(/dev\.flutter\.pigeon\.[A-Za-z0-9_.$]+/g) ?? [];
  const uniqChan = new Set(chanNames);
  push('P7', '每个方法生成一条独立通道（通道数 = 方法数）', uniqChan.size === methodCount,
    `通道=${uniqChan.size} 方法=${methodCount}`);

  // P8 每个通道都要注册 handler，且都要解绑
  const setHandler = (code.match(/\.setMessageHandler\s*\(\s*new\s+PigeonHandler/g) ?? []).length;
  const unsetHandler = (code.match(/\.setMessageHandler\s*\(\s*null\s*\)/g) ?? []).length;
  push('P8', '每条通道都注册 handler 且都解绑', setHandler === methodCount && unsetHandler === methodCount,
    `注册=${setHandler} 解绑=${unsetHandler} 方法=${methodCount}`);

  // P9 getUniqueClassName 与 pluginClass 一致
  const m = code.match(/getUniqueClassName\(\)\s*:\s*string\s*\{\s*[\s\S]*?return\s+'([^']+)'/);
  push('P9', 'getUniqueClassName() 等于 pubspec pluginClass', m && m[1] === pluginClass,
    `生成=${m?.[1] ?? '(缺)'} 期望=${pluginClass}`);

  // P10 ★ reply 必须恰好被调用一次（try 里一次、catch 里一次，不得两处都调）
  const okCalls = (code.match(/PigeonReply\.ok\s*\(/g) ?? []).length;
  const errCalls = (code.match(/PigeonReply\.error\s*\(/g) ?? []).length;
  push('P10', 'reply 在 try/catch 两支各调用一次（不漏调、不重复）', okCalls === 1 && errCalls === 1,
    `ok调用=${okCalls} error调用=${errCalls}（各自定义处 1 次调用即正确）`);

  // P11 不得出现 invokeMethod（Pigeon 没有 invokeMethod）
  const hasInvoke = /\.invokeMethod\s*\(/.test(code);
  push('P11', '不出现 invokeMethod（负向：Pigeon 无此调用）', !hasInvoke,
    hasInvoke ? '出现 invokeMethod' : '未出现');

  // P12 Pigeon 插件必须有 pluginClass（走注册表）
  const hasPluginClass = /(^|\n)\s+pluginClass\s*:/.test(pubspecText);
  push('P12', 'pubspec ohos 段有 pluginClass（Pigeon 走注册表）', hasPluginClass,
    hasPluginClass ? '有' : '缺 pluginClass → 不进 GeneratedPluginRegistrant → 通道无人注册');

  // P13 L3 缺口必须带 capability 名（可诊断）
  //
  // ★★ 这条判据原先写反了：`gapLines.length > 0 || methodCount === 0`
  //   —— 意思是"必须有缺口行"，即**缺口越多越绿**，而没有缺口（全 L1）反而判红。
  //   这不是笔误，是把两件事混成了一件事：
  //     · 「缺口是否可诊断」→ 有缺口时，每行都要带能力名（本条的职责）
  //     · 「缺口是否可接受」→ 由 P19 管（0 条可用映射 = 失败）
  //   一条断言只该管一件事。混起来的后果是：真实工程里 image_picker 的
  //   9 个 L3 缺口让 P13 判绿，反过来遮掩了"一个方法都没实现"这个真问题。
  //   修法：只查"凡出现的缺口行都带能力名"，有没有缺口交给 P19。
  const gapLines = code.split('\n').filter((l) => /capability not migrated:/.test(l));
  const gapsAllNamed = gapLines.every((l) => /capability not migrated:\s*\S/.test(l));
  push('P13', 'L3 缺口抛错时带 capability 名（只查可诊断性，不要求必须有缺口）',
    gapsAllNamed,
    gapLines.length ? `${gapLines.length} 处缺口，均带能力名=${gapsAllNamed}` : '无 L3 缺口（全 L1/L2，更好）');

  // ── P14/P15 ★ 导入双向一致性 ──
  //
  // ★ 为什么必须单独查：`parseDiagnostics`（C9）只做**语法**校验，
  //   `class X implements FlutterPlugin, AbilityAware { onAttachedToAbility(b: AbilityPluginBinding) }`
  //   里 AbilityPluginBinding 没 import 时，语法完全合法，TS parser 一声不响，
  //   只在 `hvigorw assembleHap` 做类型解析时才报 TS2304 —— 与 P-49 同一类失败模式。
  //
  //   这是本文件真实踩过的坑：Pigeon 分支第一版把 import 写成固定清单，
  //   needsAbility=true 时漏了 AbilityPluginBinding 与 AbilityAware，
  //   而 checkPigeonGenerated 当时只查"通道数/回包格式"，13 条全绿放过了它。
  //   断言漏了 = 缺陷必现，只是晚到真机。
  const importedFromHar = (() => {
    const mm = code.match(/import\s*\{([\s\S]*?)\}\s*from\s*'@ohos\/flutter_ohos'/);
    if (!mm) return new Set();
    return new Set(mm[1].split(',').map((s) => s.trim()).filter(Boolean));
  })();
  // 正文 = 去掉所有 import 语句之后的代码，避免"import 行自己算引用"导致假绿
  //
  // ★★ 必须按**语句**删，不能按行删。这是 P15 第一版的实际缺陷：
  //   多行 import 长这样
  //       import {
  //         EventSink,
  //         FlutterPlugin,
  //       } from '@ohos/flutter_ohos';
  //   按 `/^\s*import\b/` 过滤只能删掉首行 `import {`，
  //   中间每个名字行都以空格开头、不以 import 开头 → 全部留在"正文"里。
  //   结果：任何名字都"在正文里出现过"，P15 变成恒真断言。
  //   变异测试（往 import 里塞未使用的 EventSink）当场把它照出来了 ——
  //   恒真断言 = 没有断言，而且比没有更危险，因为它会给出绿色的假安全感。
  const bodyOnly = code.replace(/^[ \t]*import\b[^;]*;/gm, '');

  // 字符串内容不算"使用"：注释里写 'MethodChannel'、错误信息里写 'PigeonError'
  // 都不代表真的引用了那个类型。先把字符串字面量抹成空串再匹配。
  const stripStrings = (s) => s.replace(/(['"])(?:(?!\1)[\s\S])*\1/g, '""');

  // P14 ★★ 用到的 har 类型必须都 import 了（漏 = 编译错误 TS2304）
  const HAR_TYPES = ['Any', 'BasicMessageChannel', 'FlutterPlugin', 'FlutterPluginBinding',
    'MessageHandler', 'Reply', 'StandardMessageCodec', 'AbilityAware', 'AbilityPluginBinding',
    'EventChannel', 'EventSink', 'StreamHandler', 'MethodCall', 'MethodResult', 'MethodChannel'];
  const bodyCode = stripStrings(bodyOnly);
  const usedButNotImported = HAR_TYPES.filter((n) => {
    if (importedFromHar.has(n)) return false;
    return new RegExp(`\\b${n}\\b`).test(bodyCode);
  });
  push('P14', '① 用到的 har 类型都已 import（漏 = 编译错误，C9 看不见）',
    usedButNotImported.length === 0,
    usedButNotImported.length ? `漏 import：${usedButNotImported.join(', ')}` : `${importedFromHar.size} 个 import 全对齐`);

  // P15 ★ 反向：import 的 har 名字必须在正文里真的用到（多余 = ArkTS unused 告警，CI 常当错误）
  const importedButUnused = [...importedFromHar].filter((n) => !new RegExp(`\\b${n}\\b`).test(bodyCode));
  push('P15', '② import 的名字都在正文用到（多余 = ArkTS unused 告警）',
    importedButUnused.length === 0,
    importedButUnused.length ? `未使用：${importedButUnused.join(', ')}` : '无多余 import');

  // P16 needsAbility 类回调必须声明 implements AbilityAware
  //
  // ★ 引擎识别 AbilityAware 走鸭子类型（ToolUtils.implementsInterface 用
  //   Reflect.has(obj,"onAttachedToAbility")），不写 implements **也能被回调**。
  //   所以缺 implements 不会导致功能失效，但它让 ArkTS 失去签名校验 ——
  //   方法名对、参数类型错时，同样会被 Reflect.has 命中，然后在调用时崩。
  //   写上 implements 是把这类错误从运行时前移到编译期。
  const hasAbilityCb = /onAttachedToAbility\s*\(/.test(bodyOnly);
  const implLine = bodyOnly.match(/export\s+default\s+class\s+\w+\s+implements\s+([^{]+)\{/);
  const implList = (implLine?.[1] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const abilityImplOk = !hasAbilityCb || implList.includes('AbilityAware');
  push('P16', '③ 有 onAttachedToAbility 就必须 implements AbilityAware（拿编译期签名校验）',
    abilityImplOk,
    hasAbilityCb ? `implements=[${implList.join(', ')}]` : '无 ability 回调');

  // P17 AbilityAware 配套：abilities 回调成对出现，且字段可空并在解绑时置空
  const hasOnDetachedAbility = /onDetachedFromAbility\s*\(\s*\)\s*:\s*void/.test(bodyOnly);
  const pairOk = hasAbilityCb === hasOnDetachedAbility;
  push('P17', '④ onAttachedToAbility / onDetachedFromAbility 成对出现',
    pairOk, `attached=${hasAbilityCb} detached=${hasOnDetachedAbility}`);

  // P18 ★★ 带运行时插值 suffix 的通道必须留下显式告警
  //
  //   为什么不是"必须拼出带 suffix 的名字"：拼不出来。
  //   Dart 侧是 `'...$pigeonVar_messageChannelSuffix'`，值由宿主
  //   `new Api(messageChannelSuffix: x)` 在**运行时**决定，静态解析无从得知。
  //
  //   那为什么还要查：因为静默用空后缀注册会得到一个"看起来对、实则可能对不上"的
  //   产物，症状是 Dart 侧 Future 永远 pending、零报错 —— 本项目最想消灭的那类故障。
  //   要求生成物里出现告警，是把"不可知"变成"已告知"。
  //   判据用 ets（含注释），因为告警本身就在注释里。
  const interpolatedMethods = allMethodsOf(groups).filter((m) => m.suffixInterpolated);
  const hasWarn = /⚠[\s\S]{0,400}messageChannelSuffix/.test(ets);
  push('P18', '⑤ 带运行时插值 suffix 的通道有显式告警（不可知 → 已告知）',
    interpolatedMethods.length === 0 || hasWarn,
    interpolatedMethods.length
      ? `${interpolatedMethods.length} 个带插值；告警=${hasWarn}`
      : '无插值 suffix');

  // P19 ★★ 提取到通道就必须有方法级映射（Pigeon 版的 C10）
  //
  //   ★ 这是真实工程回归时抓到的假通过，也是本文件最值得记住的一条：
  //     真实工程 ollama_app 的 image_picker 1.2.2（联邦主包）提取到 9 个 Pigeon 通道、
  //     9 个方法，但**一个都没映射上**（mappings=[]）。
  //     生成物里 9 个方法全是 `throw new Error('capability not migrated: ...')`。
  //     P1–P18 **全部通过**，Gate3 对这个包开着 —— 因为 P13 把
  //     "9 处带能力名" 当成了**满足**（它本意是查"缺口是否可诊断"，不是"缺口是否合理"）。
  //
  //     后果：对外宣称"骨架校验全通过"，实际交付的是 9 个占位空实现。
  //     到真机上每个方法都抛错，而这正是本项目要消灭的"编译通过、真机不可用"。
  //
  //   判据：有通道就必须有映射。0 映射只有一种合法解释 —— 该包没有可映射的原生调用，
  //   此时应当**如实报告"仅生成骨架、0 条可用实现"**，而不是给一个绿闸门。
  //   与 MethodChannel 分支的 C10 同一口径（那条当初就是为了挡这个假通过而加的）。
  const totalMethods = allMethodsOf(groups).length;
  const usableMappings = (mappings ?? []).filter((m) => isPigeonSafeMapping(m)
    && m.level && m.level !== 'L3' && typeof m.code === 'string' && m.code.trim());
  const mappedCount = new Set(usableMappings.map((m) => m.methodHint ?? m.method).filter(Boolean)).size;
  const okP19 = totalMethods === 0 || mappedCount > 0;
  push('P19', '⑥ 提取到通道时，Pigeon 专用映射不得为空（与 C10 同口径）',
    okP19,
    totalMethods === 0
      ? '未提取到 Pigeon 方法'
      : (okP19
        ? `${totalMethods} 个方法 / ${mappedCount} 条 Pigeon 专用映射、${Math.max(0, totalMethods - mappedCount)} 条 L3 缺口`
        : `${totalMethods} 个方法但 0 条 Pigeon 专用可用映射 → MethodChannel 形态映射已被拒绝`));

  // P20 ★★ 可执行代码中不得引用 MethodChannel 才有的 result/call/events。
  // 这不是"扫全文"：注释与字符串里的说明可以有这些词，真正粘贴进 lambda 的代码不行。
  const channelOnly = ['result', 'call', 'events']
    .filter((name) => new RegExp(`(^|[^\\w$.])${name}\\s*\\.`, 'm').test(executableOnly));
  push('P20', '⑦ Pigeon 无参 lambda 不引用 result/call/events（负向：TS2304）',
    channelOnly.length === 0,
    channelOnly.length ? `发现未定义标识符引用：${channelOnly.join(', ')}` : '未发现通道专用变量');

  // P21 ★★ PlatformException 的三段参数必须语义正确：code/message/details。
  const errorShape = "PigeonReply.error(reply, 'PIGEON_ERROR', '' + e, null);";
  push('P21', "⑧ 异常回包固定为 PIGEON_ERROR / 真实 message / details=null",
    code.includes(errorShape), code.split('\n').find((l) => l.includes('PigeonReply.error(reply'))?.trim() ?? '(缺)');

  return { open: failures.length === 0, checks, failures };
}

/** 把 groups 摊平成方法列表（含 suffixInterpolated 等原始字段）。 */
function allMethodsOf(groups = []) {
  const out = [];
  for (const g of groups) for (const m of g.methods ?? []) out.push(m);
  return out;
}

// ─────────────────────────────────────────────────────────────
// 自检
// ─────────────────────────────────────────────────────────────

export function runPigeonGenSelfTest() {
  const cases = [];
  const push = (id, name, pass, got) => cases.push({ id, name, pass: !!pass, got: String(got) });

  const CH = 'dev.flutter.pigeon.image_picker_android.ImagePickerApi.';
  const mkGroups = () => groupPigeonChannels([
    { name: `${CH}pickImages`, kind: 'BasicMessageChannel' },
    { name: `${CH}pickVideos`, kind: 'BasicMessageChannel' },
    { name: `${CH}retrieveLostResults`, kind: 'BasicMessageChannel' },
  ]).groups;

  // PG1 通道名解析出 pkg/class/method
  {
    const p = parsePigeonChannel(`${CH}pickImages`);
    push('PG1', '解析 dev.flutter.pigeon.<pkg>.<Class>.<method>',
      p?.pkg === 'image_picker_android' && p?.className === 'ImagePickerApi' && p?.method === 'pickImages',
      JSON.stringify(p));
  }
  // PG2 ★ 负向：非 pigeon 前缀不解析（自研 BasicMessageChannel 不许套 Pigeon）
  {
    const p = parsePigeonChannel('my/own/channel');
    push('PG2', '非 pigeon 前缀不解析（负向）', p === null, String(p));
  }
  // PG3 ★ 负向：段数不够不瞎切（宁可判不出）
  {
    const p = parsePigeonChannel('dev.flutter.pigeon.Foo');
    push('PG3', '段数不足时返回 null 而不是瞎切（负向）', p === null, String(p));
  }
  // PG4 分组：一个 API 类三个方法
  {
    const g = mkGroups();
    push('PG4', '同一 API 类的方法聚成一组', g.length === 1 && g[0].methods.length === 3,
      `groups=${g.length} methods=${g[0]?.methods.length}`);
  }
  // PG5 ★ 方法名来自通道名，不来自 invokeMethod
  {
    const g = mkGroups();
    const names = g[0].methods.map((m) => m.method).join(',');
    push('PG5', '方法名从通道名末段取得（Pigeon 无 invokeMethod）',
      names === 'pickImages,pickVideos,retrieveLostResults', names);
  }
  // PG6 生成物用 BasicMessageChannel + StandardMessageCodec
  {
    const ets = renderPigeonPlugin({
      pluginClass: 'ImagePickerPlugin', moduleName: 'image_picker_android',
      groups: mkGroups(), mappings: [], packageName: 'image_picker_android',
    });
    push('PG6', '生成物含 BasicMessageChannel 与 StandardMessageCodec.INSTANCE',
      /new\s+BasicMessageChannel\s*</.test(ets) && /StandardMessageCodec\s*\.\s*INSTANCE/.test(ets),
      `basic=${/new\s+BasicMessageChannel/.test(ets)} codec=${/StandardMessageCodec\.INSTANCE/.test(ets)}`);
  }
  // PG7 ★★ 负向：生成物不得出现 onMethodCall / MethodChannel / invokeMethod
  {
    const ets = renderPigeonPlugin({
      pluginClass: 'P', moduleName: 'p', groups: mkGroups(), mappings: [], packageName: 'p',
    });
    // ★ 只看可执行代码：注释里必然出现"Pigeon 走 methodChannel 注册路径"这类说明，
    //   扫全文会把提醒语当违规证据（本用例第一版正是因此假红）。
    const codeOnly = (s) => s.split('\n')
      .map((l) => l.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/, ''))
      .join('\n');
    const bad = ['onMethodCall', 'MethodChannel', 'invokeMethod'].filter((k) => new RegExp(k).test(codeOnly(ets)));
    push('PG7', '生成物不含 onMethodCall/MethodChannel/invokeMethod（负向）', bad.length === 0, JSON.stringify(bad));
  }
  // PG8 成功回包必须是单元素数组
  {
    const ets = renderPigeonPlugin({
      pluginClass: 'P', moduleName: 'p', groups: mkGroups(), mappings: [], packageName: 'p',
    });
    push('PG8', '成功回包为 [value]（单元素数组）',
      /list\[0\]\s*=\s*value\s*;\s*\n\s*reply\.reply\(\s*list\s*\)/.test(ets),
      ets.split('\n').filter((l) => /reply\.reply/.test(l)).join(' | '));
  }
  // PG9 失败回包必须是三元素
  {
    const ets = renderPigeonPlugin({
      pluginClass: 'P', moduleName: 'p', groups: mkGroups(), mappings: [], packageName: 'p',
    });
    push('PG9', '失败回包为 [code, message, details]（三元素）',
      /list\[0\]\s*=\s*code\s*;[\s\S]{0,80}list\[1\]\s*=\s*message\s*;[\s\S]{0,80}list\[2\]\s*=\s*details\s*;/.test(ets),
      '三元素顺序');
  }
  // PG10 ★ 负向：只有 L3 缺口时仍必须回包（不许漏调 reply → Future 永远 pending）
  {
    const ets = renderPigeonPlugin({
      pluginClass: 'P', moduleName: 'p', groups: mkGroups(), mappings: [], packageName: 'p',
    });
    const wrapTryCatch = /try\s*\{[\s\S]{0,200}PigeonReply\.ok[\s\S]{0,200}\}\s*catch[\s\S]{0,120}PigeonReply\.error/.test(ets);
    push('PG10', 'L3 缺口也走 try/catch 保证 reply 必被调用（负向：漏调即卡死）', wrapTryCatch,
      `try/catch 包裹=${wrapTryCatch}`);
  }
  // PG11 每条通道都 setMessageHandler(null) 解绑
  {
    const ets = renderPigeonPlugin({
      pluginClass: 'P', moduleName: 'p', groups: mkGroups(), mappings: [], packageName: 'p',
    });
    const n = (ets.match(/\.setMessageHandler\s*\(\s*null\s*\)/g) ?? []).length;
    push('PG11', '每条通道都解绑 setMessageHandler(null)', n === 3, `解绑=${n}/3`);
  }
  // PG12 getUniqueClassName == pluginClass
  {
    const ets = renderPigeonPlugin({
      pluginClass: 'MyPlugin', moduleName: 'p', groups: mkGroups(), mappings: [], packageName: 'p',
    });
    push('PG12', 'getUniqueClassName() 返回 pluginClass', /return\s+'MyPlugin'/.test(ets),
      ets.match(/return\s+'([^']+)'/)?.[1] ?? '(缺)');
  }
  // PG13 ★ 负向：pluginClass 缺失时校验必须红（Pigeon 走注册表，缺了就不进注册表）
  {
    const ets = renderPigeonPlugin({
      pluginClass: 'P', moduleName: 'p', groups: mkGroups(), mappings: [], packageName: 'p',
    });
    const bad = checkPigeonGenerated({
      ets, pluginClass: 'P', groups: mkGroups(), pubspecText: 'ohos:\n  ffiPlugin: true\n',
    });
    push('PG13', 'pubspec 缺 pluginClass 被判失败（负向）', bad.failures.includes('P12'), JSON.stringify(bad.failures));
  }
  // PG14 正例：完整正确的生成物 + 正确 pubspec 必须全绿
  //
  // ★ 这条曾被 P19 判红，而 P19 是对的 —— 旧 PG14 的 mappings 传的是空数组，
  //   等于"一个方法都没接上"却自称"完整正确"。补上真实映射后才是真的正例。
  //   这也是一个提醒：**正例必须自身合规**，否则新加的负向断言会先把它照出来，
  //   此时要判断"是断言太严"还是"正例本来就不合格"——这次是后者。
  {
    const groups = mkGroups();
    const mappings = groups[0].methods.map((m) => ({
      methodHint: m.method, level: 'L1', code: 'return true;', protocol: 'pigeon',
    }));
    const ets = renderPigeonPlugin({
      pluginClass: 'ImagePickerPlugin', moduleName: 'image_picker_android',
      groups, mappings, packageName: 'image_picker_android',
    });
    const r = checkPigeonGenerated({
      ets, pluginClass: 'ImagePickerPlugin', groups, mappings,
      pubspecText: '    platforms:\n      ohos:\n        pluginClass: ImagePickerPlugin\n',
    });
    push('PG14', '完整正确的 Pigeon 生成物通过全部校验（含 P19 有映射）',
      r.open, JSON.stringify(r.failures));
  }
  // PG15 ★ 负向：把生成物换成 MethodChannel 模板 → 必须红（锁定"不许套错模板"）
  {
    const groups = mkGroups();
    const fake = [
      "import { MethodChannel, MethodCall, MethodResult } from '@ohos/flutter_ohos';",
      'export default class P {',
      '  onMethodCall(call: MethodCall, result: MethodResult): void {',
      "    result.notImplemented();",
      '  }',
      '}',
    ].join('\n');
    const r = checkPigeonGenerated({
      ets: fake, pluginClass: 'P', groups,
      pubspecText: 'ohos:\n  pluginClass: P\n',
    });
    push('PG15', 'MethodChannel 模板冒充 Pigeon 被判失败（负向）',
      r.failures.includes('P1') && r.failures.includes('P3'), JSON.stringify(r.failures));
  }
  // PG16 suffix 必须原样保留在通道名里（丢掉 suffix 等于换通道）
  {
    const withSuffix = `${CH}pickImages`;
    const ets = renderPigeonPlugin({
      pluginClass: 'P', moduleName: 'p',
      groups: groupPigeonChannels([{ name: withSuffix }]).groups,
      mappings: [], packageName: 'p',
    });
    push('PG16', '通道名逐字保留（含后缀）', ets.includes(`'${withSuffix}'`), withSuffix);
  }
  // PG17 多个 API 类要各自分组（不同 Class 不能合并）
  {
    const g = groupPigeonChannels([
      { name: `${CH}pickImages` },
      { name: 'dev.flutter.pigeon.image_picker_android.MessagesApi.fetchData' },
    ]).groups;
    push('PG17', '不同 API 类拆成多组', g.length === 2, `groups=${g.length}`);
  }

  // ── PG18–PG22 导入双向一致性 + AbilityAware 绑定 ──
  //
  // ★ 这五条的来历：Pigeon 分支把 import 写成固定清单，
  //   needsAbility=true 时漏了 AbilityPluginBinding（→ 编译错误 TS2304）
  //   和 AbilityAware（→ 失去编译期签名校验）。而当时的 13 条 P 校验
  //   只查ова通道数/回包格式，**全绿放过了它**。
  //   凡"没被断言覆盖的生成逻辑"，缺陷必然出现，只是晚到 hvigor 构建或真机。
  const mkPlugin = (needsAbility) => renderPigeonPlugin({
    pluginClass: 'P', moduleName: 'p', groups: mkGroups(),
    mappings: [{ methodHint: 'pickImages', level: 'L3' }],
    packageName: 'p', needsAbility,
  });
  const gateOf = (ets) => checkPigeonGenerated({
    ets, pluginClass: 'P', groups: mkGroups(), pubspecText: '  pluginClass: P\n',
  });

  // PG18 needsAbility=false 时不得出现 Ability 相关 import/字段（多余 = unused 告警）
  {
    const ets = mkPlugin(false);
    const leaked = ['AbilityAware', 'AbilityPluginBinding', '@kit.AbilityKit', 'abilityContext']
      .filter((k) => ets.includes(k));
    push('PG18', 'needsAbility=false 时不输出任何 Ability 相关代码（负向）',
      leaked.length === 0, JSON.stringify(leaked));
  }
  // PG19 ★★ needsAbility=true 时必须 import AbilityPluginBinding（漏 = 编译错误）
  {
    const ets = mkPlugin(true);
    const imp = ets.match(/import\s*\{([\s\S]*?)\}\s*from\s*'@ohos\/flutter_ohos'/)?.[1] ?? '';
    push('PG19', 'needsAbility=true 时 import 了 AbilityPluginBinding（漏 = TS2304）',
      /AbilityPluginBinding/.test(imp), imp.replace(/\s+/g, ' ').trim());
  }
  // PG20 ★★ needsAbility=true 时类声明必须 implements AbilityAware
  {
    const ets = mkPlugin(true);
    const decl = ets.split('\n').find((l) => /^export default class/.test(l)) ?? '';
    push('PG20', 'needsAbility=true 时 implements AbilityAware', /implements[^{]*AbilityAware/.test(decl), decl.trim());
  }
  // PG21 ★ 变异：从正确产物里删掉 AbilityPluginBinding 的 import → P14 必须红
  {
    const ets = mkPlugin(true).replace(/^\s*AbilityPluginBinding,\s*$/m, '');
    const r = gateOf(ets);
    push('PG21', '变异·漏 import AbilityPluginBinding → P14 判红',
      r.failures.includes('P14'), JSON.stringify(r.failures));
  }
  // PG22 ★ 变异：往 import 里塞未使用的 EventSink → P15 必须红
  //
  //   ★★ 这条抓的是**断言本身**的假通过：P15 第一版用 `/^\s*import\b/` 按行过滤，
  //      只删掉 `import {` 首行，多行 import 中间的名字行全留在"正文"里，
  //      于是任何名字都"被用到"，P15 恒真。这个变异体当场把它照出来。
  {
    const ets = mkPlugin(true).replace(/^(\s*)FlutterPlugin,$/m, '$1EventSink,\n$1FlutterPlugin,');
    const r = gateOf(ets);
    push('PG22', '变异·import 多余未使用名字 → P15 判红（防恒真断言）',
      r.failures.includes('P15'), JSON.stringify(r.failures));
  }

  // ── PG23–PG26 运行时插值 suffix 的"不可知要如实告知"链路 ──
  //
  // ★ 背景：真实包 file_selector_ios-0.5.3+7 的通道名是
  //     'dev.flutter.pigeon.file_selector_ios.FileSelectorApi.openFile'
  //     '$pigeonVar_messageChannelSuffix'
  //   suffix 的值由宿主 new FileSelectorApi(messageChannelSuffix: x) 运行时决定，
  //   **静态不可知**。旧实现把它静默切成空串，产物"看起来对"，
  //   宿主真传了非空 suffix 时两侧名字对不上，Dart 侧 Future 永远 pending 且零报错。
  //   正确处理不是"假装能算出来"，而是把不可知的事实写进产物。
  const SX = '$pigeonVar_messageChannelSuffix';
  const suffixGroups = () => groupPigeonChannels([
    { name: `${CH}pickImages`, dartInterpolatedSuffix: SX },
    { name: `${CH}pickVideos` },
  ]).groups;

  // PG23 解析层：插值后缀必须被记录，不能被丢掉
  {
    const g = suffixGroups();
    const ms = g[0].methods;
    const pickImages = ms.find((m) => m.method === 'pickImages');
    const pickVideos = ms.find((m) => m.method === 'pickVideos');
    push('PG23', '解析层保留 suffixInterpolated 标记（不静默丢弃）',
      pickImages?.suffixInterpolated === true && pickVideos?.suffixInterpolated === false,
      `pickImages=${pickImages?.suffixInterpolated} pickVideos=${pickVideos?.suffixInterpolated}`);
  }
  // PG24 ★ 生成物必须留下 ⚠ 告警，且点名是哪个方法
  {
    const ets = renderPigeonPlugin({
      pluginClass: 'P', moduleName: 'p', groups: suffixGroups(), mappings: [], packageName: 'p',
    });
    const hasWarnBlock = /⚠[\s\S]{0,400}messageChannelSuffix/.test(ets);
    // 告警里必须点到具体方法名，否则看到的人不知道该改哪条
    const namesMethod = /⚠[\s\S]{0,400}pickImages/.test(ets);
    push('PG24', '⚠ 告警块存在且点名具体方法',
      hasWarnBlock && namesMethod, `warn=${hasWarnBlock} named=${namesMethod}`);
  }
  // PG25 ★ 负向：没有插值的包**不该**出现告警（否则告警变噪音，真出问题时会被人忽略）
  {
    const ets = renderPigeonPlugin({
      pluginClass: 'P', moduleName: 'p', groups: mkGroups(), mappings: [], packageName: 'p',
    });
    push('PG25', '无插值 suffix 时不输出告警（负向：防告警噪音）',
      !/⚠/.test(ets), /⚠/.test(ets) ? '出现了多余告警' : '无告警');
  }
  // PG26 ★ 变异：把告警块删掉 → P18 必须红
  {
    const ets = renderPigeonPlugin({
      pluginClass: 'P', moduleName: 'p', groups: suffixGroups(), mappings: [], packageName: 'p',
    });
    const stripped = ets.replace(/\n\s*\/\/ ⚠[\s\S]*?无报错）。/, '');
    const r = checkPigeonGenerated({
      ets: stripped, pluginClass: 'P', groups: suffixGroups(), pubspecText: '  pluginClass: P\n',
    });
    push('PG26', '变异·删掉 suffix 告警 → P18 判红',
      r.failures.includes('P18'), JSON.stringify(r.failures));
  }
  // PG27 ★★ 端到端字段透传：从 extractSurface 的通道对象一路到生成物
  //
  //   ★ 这条的来历（真实包 file_selector_ios-0.5.3+7 实测）：
  //     suffix 在 extractDartSurface 里被正确切掉并记进 dartInterpolatedSuffix，
  //     但 extractSurface 构造 channels Map 时只抄了 name/kind/file/line/methods 四个字段，
  //     **新字段被白名单吃掉**；随后 native-surface.json 输出处又是一次白名单。
  //     于是名字切对了、告警永远不出现 —— 两次白名单，两处都不报错。
  //   所以必须有一条断言盯"字段能透传到生成物"，而不是只盯 renderPigeonPlugin 本身。
  {
    // 模拟 extractSurface 产出的通道对象形态（含 dartInterpolatedSuffix）
    const surfaceChans = [
      { name: `${CH}pickImages`, kind: 'BasicMessageChannel', methods: [], dartInterpolatedSuffix: SX },
      { name: `${CH}pickVideos`, kind: 'BasicMessageChannel', methods: [], dartInterpolatedSuffix: '' },
    ];
    const groups = groupPigeonChannels(surfaceChans).groups;
    const ets = renderPigeonPlugin({
      pluginClass: 'P', moduleName: 'p', groups, mappings: [], packageName: 'p',
    });
    const onlyNamed = /⚠[\s\S]{0,300}pickImages/.test(ets) && !/⚠[\s\S]{0,300}pickVideos/.test(ets);
    push('PG27', '端到端透传：只有带插值的那个方法被点名告警',
      onlyNamed, `warn=${/⚠/.test(ets)}`);
  }

  // ── PG28–PG30 「有通道就必须有映射」—— C10 的 Pigeon 版 ──
  //
  // ★ 这组的来历（真实工程 ollama_app 回归实测）：
  //   image_picker 1.2.2 提取到 9 通道 / 9 方法，但一条都没映射上，
  //   生成物 9 个方法全是 `throw new Error('capability not migrated')`。
  //   P1–P18 **全绿**、Gate3 对这个包**开着**，对外宣称"骨架校验全通过"，
  //   实际交付 9 个占位空实现 —— 到真机每个方法都抛错。
  //   P13 本意是查"缺口是否可诊断"，却被当成了"缺口存在即合格"。
  //   这是"编译通过、真机不可用"最纯粹的一例，必须由断言挡住。
  const mkGate = (mappings) => checkPigeonGenerated({
    ets: renderPigeonPlugin({
      pluginClass: 'P', moduleName: 'p', groups: mkGroups(), mappings, packageName: 'p',
    }),
    pluginClass: 'P', groups: mkGroups(), pubspecText: '  pluginClass: P\n', mappings,
  });

  // PG28 ★★ 正例：有可用映射 → P19 绿
  {
    const r = mkGate([{ methodHint: 'pickImages', level: 'L1', code: 'return true;', protocol: 'pigeon' }]);
    push('PG28', '有可用映射时 P19 通过（正例）',
      !r.failures.includes('P19'), JSON.stringify(r.failures));
  }
  // PG29 ★★ 负例：0 条可用映射（全是 L3）→ P19 必须红
  {
    const r = mkGate([{ methodHint: 'pickImages', level: 'L3' }]);
    push('PG29', '0 条可用映射时 P19 判红（负例：防"骨架全绿交付空实现"）',
      r.failures.includes('P19'), JSON.stringify(r.failures));
  }
  // PG30 ★ 边界：groups 为空时不该误报（T3 空实现是合法结论，不是失败）
  {
    const r = checkPigeonGenerated({
      ets: '', pluginClass: 'P', groups: [], pubspecText: '  pluginClass: P\n', mappings: [],
    });
    push('PG30', '无 Pigeon 方法时不因 P19 误报（边界）',
      !r.failures.includes('P19'), JSON.stringify(r.failures));
  }
  // PG31 ★★ P13 语义锁定：缺口行必须带能力名，但"没有缺口"不得判红
  //
  //   ★ 这条锁的是一个**写反了的判据**：原 P13 是
  //     `gapLines.length > 0 || methodCount === 0` —— 即"必须有缺口行"，
  //     等价于**缺口越多越绿、全 L1 反而红**。
  //     真实后果：image_picker 的 9 个 L3 缺口让 P13 判绿，
  //     顺带遮掩了"0 条可用映射"这个真问题（由 P19 才照出来）。
  //     一条断言只该管一件事：P13 管"可诊断"，P19 管"够不够用"。
  {
    const groups = mkGroups();
    // 全 L1（无缺口）→ P13 必须绿
    const allMapped = groups[0].methods.map((m) => ({ methodHint: m.method, level: 'L1', code: 'return true;', protocol: 'pigeon' }));
    const r1 = checkPigeonGenerated({
      ets: renderPigeonPlugin({
        pluginClass: 'P', moduleName: 'p', groups, mappings: allMapped, packageName: 'p',
      }),
      pluginClass: 'P', groups, pubspecText: '  pluginClass: P\n', mappings: allMapped,
    });
    // 有缺口且带能力名 → P13 也必须绿
    const r2 = checkPigeonGenerated({
      ets: renderPigeonPlugin({
        pluginClass: 'P', moduleName: 'p', groups, mappings: [], packageName: 'p',
      }),
      pluginClass: 'P', groups, pubspecText: '  pluginClass: P\n', mappings: [],
    });
    push('PG31', 'P13 语义：无缺口不判红 + 有缺口且带名判绿（不要求必须有缺口）',
      !r1.failures.includes('P13') && !r2.failures.includes('P13'),
      `全L1=${JSON.stringify(r1.failures)} 全L3=${JSON.stringify(r2.failures)}`);
  }

  // ── PG32–PG35：Pigeon 专用映射与错误语义回归锁 ──
  {
    const mappings = [{ methodHint: 'pickImages', level: 'L1', code: 'return true;', protocol: 'pigeon' }];
    const ets = renderPigeonPlugin({
      pluginClass: 'P', moduleName: 'p', groups: mkGroups(), mappings, packageName: 'p',
    });
    const r = checkPigeonGenerated({
      ets, pluginClass: 'P', groups: mkGroups(), mappings, pubspecText: '  pluginClass: P\n',
    });
    push('PG32', 'protocol=pigeon 的映射可进入 lambda，P19/P20 均绿（正例）',
      ets.includes('return true;') && !r.failures.includes('P19') && !r.failures.includes('P20'),
      JSON.stringify(r.failures));
  }
  {
    const mappings = [{ methodHint: 'pickImages', level: 'L1', code: 'result.success(true);' }];
    const ets = renderPigeonPlugin({
      pluginClass: 'P', moduleName: 'p', groups: mkGroups(), mappings, packageName: 'p',
    });
    const r = checkPigeonGenerated({
      ets, pluginClass: 'P', groups: mkGroups(), mappings, pubspecText: '  pluginClass: P\n',
    });
    push('PG33', '普通 MethodChannel 映射不得粘贴进 Pigeon lambda，且 P19 判红（负向）',
      !ets.includes('result.success(true)') && r.failures.includes('P19') && !r.failures.includes('P20'),
      JSON.stringify(r.failures));
  }
  {
    const mappings = [{ methodHint: 'pickImages', level: 'L1', code: 'return true;', pigeonSafe: true }];
    const ets = renderPigeonPlugin({
      pluginClass: 'P', moduleName: 'p', groups: mkGroups(), mappings, packageName: 'p',
    }).replace('      return true;', '      result.success(true);');
    const r = checkPigeonGenerated({
      ets, pluginClass: 'P', groups: mkGroups(), mappings, pubspecText: '  pluginClass: P\n',
    });
    push('PG34', '人工注入 result.success 后 P20 必须判红（变异测试）',
      r.failures.includes('P20'), JSON.stringify(r.failures));
  }
  {
    const errors = renderPigeonPlugin({
      pluginClass: 'P', moduleName: 'p', groups: mkGroups(), mappings: [], packageName: 'p',
    });
    const r = checkPigeonGenerated({
      ets: errors, pluginClass: 'P', groups: mkGroups(), pubspecText: '  pluginClass: P\n', mappings: [],
    });
    push('PG35', "异常回包锁死 PIGEON_ERROR / 真实 message / null details",
      !r.failures.includes('P21') && errors.includes("'PIGEON_ERROR', '' + e, null")
      && !/this\.capability/.test(errors),
      errors.split('\n').find((l) => l.includes('PigeonReply.error(reply'))?.trim() ?? '(缺)');
  }

  return cases;
}