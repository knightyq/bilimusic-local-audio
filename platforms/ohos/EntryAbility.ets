import { RustAbility, WebHost } from '@ohos-rs/ability';
import { AbilityConstant, Want } from '@kit.AbilityKit';
import { window } from '@kit.ArkUI';
import native from 'libbilimusic_lib.so';
import { PlayerPlugin } from './PlayerPlugin';
import { PluginPages } from './PluginPages';

export default class EntryAbility extends RustAbility {
  public moduleName: string = 'bilimusic_lib';
  public defaultPage: boolean = true;
  public mode: 'xcomponent' | 'webview' = 'webview';
  private player: PlayerPlugin | null = null;
  private pages: PluginPages = new PluginPages();

  async onCreate(want: Want, launchParam: AbilityConstant.LaunchParam): Promise<void> {
    WebHost.configureBackNavigation(
      "!window.dispatchEvent(new Event('bilimusic-back', {cancelable:true}))",
      () => { void this.context.moveAbilityToBackground().catch(() => {}); }
    );
    this.player = new PlayerPlugin(this.context);
    native.tauriOhosPluginInitialize(raw => {
      if (!this.pages.dispatch(raw)) this.player?.dispatch(raw);
    },
      this.context.filesDir, this.context.cacheDir, this.context.tempDir);
    await super.onCreate(want, launchParam);
  }

  async onWindowStageCreate(stage: window.WindowStage): Promise<void> {
    const win = stage.getMainWindowSync();
    await this.player?.setWindow(win).catch(() => {});
    await super.onWindowStageCreate(stage);
    this.pages.setWindow(win.getUIContext());
  }

  onMemoryLevel(level: AbilityConstant.MemoryLevel): void {
    native.bilimusicOhosMemoryPressure();
    super.onMemoryLevel(level);
  }

  async onDestroy(): Promise<void> {
    WebHost.configureBackNavigation("");
    try { this.pages.close(); await this.player?.destroy(); }
    finally { native.tauriOhosPluginClose(); await super.onDestroy(); }
  }
}
