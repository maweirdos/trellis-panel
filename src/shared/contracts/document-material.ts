export const developmentPrdKind = 'trellis-prd'
export const projectFileSourceKind = 'trellis-file'
export const documentMaterialKinds = ['product-requirement', developmentPrdKind, 'design', 'spec', 'code', 'feedback', 'other'] as const
export type DocumentMaterialKind = typeof documentMaterialKinds[number]
