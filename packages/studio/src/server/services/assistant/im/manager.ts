import type {
  AssistantDispatchRecord,
  AssistantImChannelStatus,
  AssistantImConfig,
  AssistantImKind,
} from '../../../../shared/assistant.js'
import type { ExecutionHub } from '../../execution-hub/hub.js'
import { identitySummary } from '../../identity.js'
import type { AssistantStore } from '../store.js'
import {
  type ImConfigConflict,
  checkImIdentityConflict,
  createAssistantImConfigStore,
} from './config.js'
import { FeishuGlobalImAdapter } from './feishu-adapter.js'
import { GlobalImRouter } from './router.js'
import type { GlobalImChannel } from './types.js'

export class GlobalImManager {
  readonly configStore = createAssistantImConfigStore()
  private hub: ExecutionHub | null = null
  private feishu: FeishuGlobalImAdapter
  private readonly router: GlobalImRouter

  constructor(private readonly assistantStore: AssistantStore) {
    const initial = this.configStore.readConfig()
    this.router = new GlobalImRouter({
      assistantStore: this.assistantStore,
      configStore: this.configStore,
      getHub: () => this.hub,
      getChannel: (kind) => this.getChannel(kind),
    })
    this.feishu = new FeishuGlobalImAdapter(
      initial.feishu,
      (msg) => this.router.handleInbound(msg),
      () => this.configStore.countBindings('feishu'),
      (action) => this.router.handleCardAction(action),
    )
  }

  private getChannel(kind: AssistantImKind): GlobalImChannel | undefined {
    if (kind === 'feishu') return this.feishu
    return undefined
  }

  setHub(hub: ExecutionHub | null): void {
    this.hub = hub
  }

  async start(): Promise<void> {
    const cfg = this.configStore.readConfig()
    this.feishu.updateConfig(cfg.feishu)
    await this.feishu.start()
  }

  async stop(): Promise<void> {
    await this.feishu.stop()
  }

  async restartFeishu(): Promise<AssistantImChannelStatus> {
    const cfg = this.configStore.readConfig()
    this.feishu.updateConfig(cfg.feishu)
    await this.feishu.start()
    return this.feishu.status()
  }

  describe(): {
    config: AssistantImConfig
    statuses: AssistantImChannelStatus[]
    conflicts: ImConfigConflict[]
    feishuIdentities: Array<{ id: string; label: string; appId: string | null; botReady: boolean }>
  } {
    const config = this.configStore.readConfig()
    const summary = identitySummary()
    const feishuList = summary.feishuList?.length
      ? summary.feishuList
      : [{ id: 'default', label: '默认飞书机器人', appId: summary.feishu.appId, botReady: summary.feishu.botReady }]
    return {
      config,
      statuses: [this.feishu.status()],
      conflicts: checkImIdentityConflict(config.feishu),
      feishuIdentities: feishuList.map((item) => ({
        id: item.id,
        label: item.label,
        appId: item.appId ?? null,
        botReady: Boolean(item.botReady),
      })),
    }
  }

  async saveAndReload(input: unknown) {
    const saved = this.configStore.saveConfig(input)
    this.feishu.updateConfig(saved.feishu)
    await this.feishu.start()
    return this.describe()
  }

  async onDispatchCallback(
    dispatch: AssistantDispatchRecord,
    info: { projectId: string; ticketId?: string; kind: string; category?: string; text: string; messageId: string },
  ): Promise<'sent' | 'failed' | 'skipped'> {
    return this.router.forwardCallback(dispatch, info)
  }

  async onSystemAlert(info: {
    projectId: string
    kind: string
    incidentId?: string
    level?: number
    ticketId?: string
    text: string
    messageId: string
  }): Promise<'sent' | 'failed' | 'skipped'> {
    return this.router.forwardSystemAlert(info)
  }
}
