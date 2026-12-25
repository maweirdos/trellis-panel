import { userInfo } from 'node:os'
import { checkedDirectory, hash, pathKey } from './files'

/** 独立计算本机私密会话创建者标识，供 workflow / private-conversations 共用且不引入 daemon-client。 */
export function localPrivateCreatorIdentity(userDataDir: string): string {
  return `local-${hash(JSON.stringify([pathKey(checkedDirectory(userDataDir)), userInfo().username]))}`
}
