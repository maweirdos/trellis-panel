import { BarChart3, Bot, CircleUser, Cpu, Database, Gauge, Globe, Info, Mic, Palette, Plug, Server, Settings2, Smartphone, type LucideIcon } from 'lucide-react'
import type { Page } from '@/store'
import type { SettingsView } from './navigation'

export type SettingsGroup = '偏好设置' | '智能与连接' | '应用管理'

export interface SettingsDestination {
  id: string
  title: string
  description: string
  icon: LucideIcon
  page: Page
  view?: SettingsView
  group: SettingsGroup
  keywords: readonly string[]
}

const GENERAL_SETTINGS: SettingsDestination = {
  id: 'preferences',
  title: '通用',
  description: '启动行为、快捷键与本机偏好。',
  icon: Settings2,
  page: 'settings',
  view: 'preferences',
  group: '偏好设置',
  keywords: ['偏好', '启动', '开机', '快捷键', '引导', '向导', '首次设置', 'general', 'preferences', 'startup', 'shortcuts', 'onboarding']
}

export const SETTINGS_DESTINATIONS: readonly SettingsDestination[] = [
  GENERAL_SETTINGS,
  {
    id: 'profile',
    title: '个人资料',
    description: '查看当前账号身份，并设置这台设备上显示的个人头像。',
    icon: CircleUser,
    page: 'settings',
    view: 'profile',
    group: '偏好设置',
    keywords: ['头像', '用户', '账号', 'profile', 'avatar', 'account']
  },
  {
    id: 'appearance',
    title: '外观',
    description: '调整主题、界面密度与显示偏好。',
    icon: Palette,
    page: 'settings',
    view: 'appearance',
    group: '偏好设置',
    keywords: ['主题', '密度', '紧凑', '标准', '舒适', '放大', '字号', '字体', '深色', '浅色', '亮色', 'appearance', 'theme', 'density', 'font']
  },
  {
    id: 'voice',
    title: '语音',
    description: '配置麦克风、本地转写模型、个人词典与转写整理。',
    icon: Mic,
    page: 'settings',
    view: 'voice',
    group: '偏好设置',
    keywords: ['语音', '听写', '麦克风', '转写', '模型', 'Whisper', '词典', '静音', 'voice', 'speech', 'dictation', 'microphone', 'whisper']
  },
  {
    id: 'models',
    title: '模型供应商',
    description: '管理模型服务、连接凭据与可用模型。',
    icon: Cpu,
    page: 'models',
    group: '智能与连接',
    keywords: ['模型', '供应商', '凭据', '密钥', 'API', 'provider', 'model', 'token']
  },
  {
    id: 'usage',
    title: '用量统计',
    description: '查看各模型 Token 消耗、估算费用、官方订阅配额与 API 余额。',
    icon: BarChart3,
    page: 'settings',
    view: 'usage',
    group: '智能与连接',
    keywords: ['用量', 'token', '费用', '配额', '额度', '限额', '余额', '账单', '统计', '历史', 'codex', 'claude', 'antigravity', 'opencode', 'gemini', 'deepseek', '中转站', 'usage', 'quota', 'cost', 'billing']
  },
  {
    id: 'providers',
    title: 'Provider',
    description: '读取官方目录并管理本机 ACP provider。',
    icon: Bot,
    page: 'settings',
    view: 'providers',
    group: '智能与连接',
    keywords: ['Agent', 'ACP', 'Registry', 'provider', '本地', '目录', '能力']
  },
  {
    id: 'gateway',
    title: 'MCP服务',
    description: '管理 MCP 服务及应用与项目的工具连接。',
    icon: Plug,
    page: 'gateway',
    group: '智能与连接',
    keywords: ['MCP', '工具', '服务', '网关', '应用', '项目', 'gateway', 'server']
  },
  {
    id: 'daemon',
    title: '后台服务',
    description: '查看后台服务状态，管理后台运行行为。',
    icon: Server,
    page: 'settings',
    view: 'daemon',
    group: '应用管理',
    keywords: ['后台', '守护进程', '常驻', '退出', '重启', '续接', '会话恢复', 'daemon', 'background']
  },
  {
    id: 'resources',
    title: '资源监控',
    description: '',
    icon: Gauge,
    page: 'settings',
    view: 'resources',
    group: '应用管理',
    keywords: ['资源', '监控', '性能', 'CPU', '内存', 'GPU', '网络', '磁盘', '进程', '优先级', '并发', '限核', 'resource', 'monitor', 'performance', 'memory', 'process', 'priority']
  },
  {
    id: 'network',
    title: '网络服务',
    description: '配置本机网络服务的访问与连接。',
    icon: Globe,
    page: 'settings',
    view: 'network',
    group: '应用管理',
    keywords: ['网络', '服务', '端口', '地址', '访问', 'HTTP', 'network', 'port']
  },
  {
    id: 'mobile',
    title: '移动操控',
    description: '开启手机端远程连接、扫码配对与已授权设备管理。',
    icon: Smartphone,
    page: 'settings',
    view: 'mobile',
    group: '应用管理',
    keywords: ['手机', '移动', '远程', '操控', '扫码', '配对', '二维码', '局域网', 'Tailscale', 'iOS', 'Android', 'mobile', 'remote', 'qr', 'pairing']
  },
  {
    id: 'storage',
    title: '存储空间',
    description: '查看本机存储占用，管理可清理的数据。',
    icon: Database,
    page: 'settings',
    view: 'storage',
    group: '应用管理',
    keywords: ['存储', '空间', '磁盘', '缓存', '清理', '数据', '归档', '会话', '恢复', 'storage', 'cache', 'archive']
  },
  {
    id: 'about',
    title: '关于',
    description: '查看应用版本、许可证与项目链接。',
    icon: Info,
    page: 'settings',
    view: 'about',
    group: '应用管理',
    keywords: ['版本', '更新', '许可证', '开源', 'crux', 'about', 'version', 'license']
  }
]

export function getSettingsDestination(page: Page, view: SettingsView): SettingsDestination {
  return SETTINGS_DESTINATIONS.find((destination) => destination.page === page && (destination.view === undefined || destination.view === view)) ?? GENERAL_SETTINGS
}
