import { developmentPrdKind, type DocumentMaterialKind } from '@shared/contracts/document-material'

export const documentKindLabels: Record<DocumentMaterialKind, string> = {
  'product-requirement': '产品需求',
  [developmentPrdKind]: '开发 PRD',
  design: '技术设计',
  spec: '规范',
  code: '代码',
  feedback: '反馈',
  other: '文档'
}

export function documentKindLabel(value: string): string {
  return Object.hasOwn(documentKindLabels, value) ? documentKindLabels[value as DocumentMaterialKind] : value
}
