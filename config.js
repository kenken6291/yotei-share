/**
 * ============================================================
 *  タスクスケジューラ 設定ファイル (config.js)
 * ------------------------------------------------------------
 *  ・コード本体（app.js）を書き換えずに設定を変更できます。
 *  ・アプリ画面の「⚙️ 設定」で入力した値は端末（localStorage）に保存され、
 *    このファイルの値より優先されます。
 *  ・Gemini APIキーはここには書きません。GAS のスクリプトプロパティ
 *    GEMINI_API_KEYS（第1,第2,第3 をカンマ区切り）に設定してください。
 *    GAS が中継して呼び出すため、キーは公開リポジトリにも各端末にも出ません。
 * ============================================================
 */
window.APP_CONFIG = {
  APP_NAME: 'タスクスケジューラ',
  VERSION: 'v1.5.0',

  /*
   * GAS ウェブアプリURL（https://script.google.com/macros/s/xxxx/exec）
   * ★管理者がここに1回書けば、家族・友人の端末では設定不要です。
   */
  GAS_URL: 'https://script.google.com/macros/s/AKfycbz51kPgC200O13koB8NMga5E1dAJ7AuulBX_6LORgKfmElC7r38TI2N_8By9EIuFmaGew/exec',

  /*
   * 家族は設定不要モード
   *   SHOW_SETTINGS_BUTTON: false → ヘッダーの⚙️を隠す（フッターの「管理者設定」から開ける）
   *   ※ GAS_URL が空のときは、管理者が設定できるよう⚙️を自動で表示します
   */
  SHOW_SETTINGS_BUTTON: false,

  /*
   * Googleカレンダー直接連携用 OAuth クライアントID（Google Cloud で作成。README 参照）
   * 例: '123456789-xxxx.apps.googleusercontent.com'
   * 空のままでも .ics ファイル連携と「Googleカレンダーに追加」リンクは使えます。
   */
  GOOGLE_CLIENT_ID: '438422532677-blair39gcvnksagtpp2pnsv323fqgjbp.apps.googleusercontent.com',

  /*
   * 表示名 → 実モデルIDのマッピング
   * 新しいモデルが出たら model の値だけ書き換えればOK（画面の設定からも変更可）
   */
  MODEL_MAP: {
    hydrogen: { label: '4 Hydrogen', description: '日々の暮らしをサポート', model: 'gemini-3.8-flash-lite' },
    neon:     { label: '4 Neon',     description: '詳細な分析（New）',       model: 'gemini-3.8-flash' },
    carbon:   { label: '4 Carbon',   description: 'コードと複雑な作業',       model: 'gemini-3.8-pro' }
  },

  /*
   * 指定モデルが存在しない・廃止された（404等）場合に試す代替モデル。
   * さらに失敗した場合は、GASから利用可能なモデル一覧を取得して同系統の最新モデルへ自動で切り替え、
   * その端末の設定に記憶します（モデル廃止のたびにコードを直す必要はありません）。
   */
  FALLBACK_MODELS: ['gemini-3.8-flash'],

  /*
   * 思考レベル（Thinking Level）→ APIパラメータの対応
   *   gemini-2.5 系 : generationConfig.thinkingConfig.thinkingBudget（トークン数）
   *   gemini-3 系   : generationConfig.thinkingConfig.thinkingLevel（文字列）
   *   モデルIDから自動判定。パラメータが拒否された場合は思考設定なしで自動再試行します。
   */
  THINKING: {
    budget: { low: 1024, medium: 8192, high: 24576 },
    level:  { low: 'low', medium: 'medium', high: 'high' }
  },

  DEFAULT_MODE: 'auto',      // 'auto' | 'hydrogen' | 'neon' | 'carbon'
  DEFAULT_THINKING: 'medium', // 'low' | 'medium' | 'high'

  /* Gemini TTS（音声読み上げ） */
  TTS: {
    model: 'gemini-3.8-flash-tts',
    voice: 'Kore',
    voices: [
      { id: 'Kore', label: 'Kore（落ち着いた声）' },
      { id: 'Aoede', label: 'Aoede（明るく軽やか）' },
      { id: 'Puck', label: 'Puck（元気・快活）' },
      { id: 'Charon', label: 'Charon（低めで知的）' },
      { id: 'Leda', label: 'Leda（若々しい）' },
      { id: 'Orus', label: 'Orus（しっかり）' },
      { id: 'Zephyr', label: 'Zephyr（さわやか）' },
      { id: 'Sulafat', label: 'Sulafat（あたたかい）' }
    ],
    maxChunkChars: 300 // 長文は分割して順に生成・再生（GAS中継のため短めが快適）
  },

  SPEECH_LANG: 'ja-JP',      // 音声入力の言語
  REMINDER_CHECK_SEC: 30,    // リマインダー確認間隔（秒）
  MAX_UPLOAD_MB: 10,         // 添付ファイルの上限（MB）

  /* Google Earth Studio 出力の既定値 */
  EARTH_STUDIO: {
    frameRate: 30,
    width: 1920,
    height: 1080,
    durationSec: 20,
    altitudeM: 800,
    radiusM: 1200,
    orbits: 1
  }
};
