export interface Member {
  id: string
  name: string
  avatarColor: string
  role: 'Admin' | 'Member' | 'Guest'
}

export interface Label {
  id: string
  name: string
  color: string // label 色系: indigo|emerald|grey|crimson|yellow|orange|pink|purple
}
