import { FlutterPage } from '@ohos/flutter_ohos';

@Entry
@Component
struct Index {
  @State viewId: string = "flutter_page";

  build() {
    Column() {
      FlutterPage({ viewId: this.viewId })
    }
    .width('100%')
    .height('100%')
  }
}
