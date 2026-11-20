# MixedEntryAbility 接入契约（未构建验证）

> 本文件是设计契约说明，不是可编译模板。混合开发入口需要真实 Flutter module / har
> 与宿主 Ability 才能构建验证；在完成该验证前，不得把它标成「已通过」。

## 契约要点

1. 宿主 `UIAbility` 实现 `ExclusiveAppComponent`；
2. `onCreate` 中调用 `FlutterManager.getInstance().pushUIAbility(this)`；
3. 实现 `detachFromFlutterEngine()` 与 `getAppComponent()`；
4. 页面跳转使用 `FlutterEntry` + `FlutterView` + `FlutterPage({ viewId })` 三件套，
   `viewId` 由 `FlutterManager` 分配。

## 伪代码

```ts
import { UIAbility } from '@kit.AbilityKit';
import { FlutterManager, ExclusiveAppComponent } from '@ohos/flutter_ohos';

export default class MixedEntryAbility extends UIAbility implements ExclusiveAppComponent {
  onCreate(want, launchParam): void {
    super.onCreate(want, launchParam);
    FlutterManager.getInstance().pushUIAbility(this);
  }

  detachFromFlutterEngine(): void {
    // 由 FlutterManager 在引擎销毁时调用；清理宿主侧持有的引用。
  }

  getAppComponent(): UIAbility {
    return this;
  }
}
```

## 来源

`docs/design-proposal.md` §六 的 EntryAbility 契约与 L4 混合开发条目；
`references/verification-protocol.md` 的 `FlutterEntry`/`FlutterView`/`FlutterPage` 三件套判别。
