import type { CapacitorConfig } from '@capacitor/cli'

const config: CapacitorConfig = {
  appId: 'dev.crux.mobile',
  appName: 'Crux',
  webDir: 'dist',
  server: {
    /**
     * Android WebView enforces mixed-content blocking when the app origin uses `https://localhost`,
     * which blocks requests to LAN/Tailscale HTTP hosts (`http://192.168.x.x:39610`, `ws://...`).
     * Keeping `androidScheme: 'http'` (`http://localhost`, a W3C secure context) alongside
     * `res/xml/network_security_config.xml` lets the native shell reach local/private HTTP/WS hosts
     * and HTTPS/WSS tunnels alike, while public internet cleartext remains disallowed.
     */
    androidScheme: 'http',
    iosScheme: 'capacitor',
    allowNavigation: ['*'],
  },
  ios: {
    contentInset: 'never',
    preferredContentMode: 'mobile',
    allowsLinkPreview: false,
  },
  android: {
    allowMixedContent: false,
  },
  plugins: {
    Keyboard: {
      resize: 'native',
      resizeOnFullScreen: true,
    },
    StatusBar: {
      overlaysWebView: true,
    },
  },
}

export default config
