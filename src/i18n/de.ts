/**
 * German catalogue (de-DE). Loaded only when the chosen language is `de`
 * (`import()` inside `LOADERS`), so it never enters the boot chunk.
 *
 * Review: reviewed by the author (claude-opus-5-6, issue #30), string by string
 * against `en.ts` and on the rendered surfaces. No native speaker has read it
 * yet; whoever does should replace this line with their name.
 *
 * Glossary, decided once and identical in menus, `aria-label` and `title`:
 * - note → Notiz · folder → Ordner · property → Eigenschaft · agent → Agent
 * - tag → Tag (neuter: "das Tag", "die Tags"), as in Obsidian. It is spelled
 *   like "der Tag" (day), so copy about days says "täglich", "heute" or
 *   "Tageskontingent" and never counts bare "Tag".
 * - sync → Synchronisierung / synchronisieren, never "Abgleich". Compounds and
 *   short labels use "Sync-" ("Sync-Fehler"), because the full word does not fit.
 * - pane (a split of the workspace) → Bereich · side panel → Seitenleiste ·
 *   tab → Tab · seat → Platz · quota → Kontingent · owner → Eigentümer
 * - balance and credit → Guthaben · top up → aufladen · charge → Kosten
 * - operation → Vorgang, writing action → Schreibvorgang
 * - Kept in English: Canvas (neuter: "das Canvas", not "Leinwand") and Vault
 *   (masculine: "der Vault"), both as in Obsidian's German interface; Markdown,
 *   technical jargon (DOM, PITR, Yjs, CRDT, uid) and the brand names.
 * - Labels of the desktop app are quoted in English, because that app ships in
 *   English only: "Sign in with my account" is what the person sees there.
 *
 * Voice and typography:
 * - "du", lowercase; buttons and menu items are infinitives ("Löschen").
 * - Quotes are „ “ and a dash is a spaced en dash ( – ).
 * - A non-breaking space (U+00A0, typed literally) goes between a number and its
 *   unit or currency sign and inside "z. B.". `tests/i18n-de.test.ts` fails on an
 *   ordinary space there.
 * - German has only `one` and `other`, and 0 takes `other` ("0 Notizen"), so
 *   `plural()` never selects `many` here. The `*Many` keys exist because `Messages`
 *   requires them: they repeat the `other` wording, which is never shown. A count
 *   outside `plural()` is written so nothing has to agree with it
 *   ("Importierte Notizen: {count}").
 */
import type { Messages } from './index.ts'

export const de: Messages = {
  app: {
    loading: 'Wird geladen…',
    untitled: 'Ohne Titel',
    untitledFile: 'ohne-titel',
    folderFile: 'ordner',
    someone: 'Jemand',
    anonymous: 'Anonym',
    unnamedPerson: 'Ohne Namen',
    editorPlaceholder: 'Schreib los…',
    folderName: 'Ordner',
    noAccess: 'Diese Notiz existiert nicht oder du hast keinen Zugriff.',
    loadingEditor: 'Editor wird geladen…',
  },
  units: {
    bytes: '{value} B',
    kilobytes: '{value} KB',
    megabytes: '{value} MB',
  },
  note: {
    tagOne: '{count} Tag',
    tagMany: '{count} Tags',
    propertyOne: '{count} Eigenschaft',
    propertyMany: '{count} Eigenschaften',
    propertyOther: '{count} Eigenschaften',
    renamedTag: 'Tag in {count} Notiz umbenannt.',
    renamedTagMany: 'Tag in {count} Notizen umbenannt.',
    renamedTagOther: 'Tag in {count} Notizen umbenannt.',
    renameTag: 'umbenennen…',
    tagOther: '{count} Tags',
    deleteTitle: '„{title}“ löschen?',
    deleteBody: 'Die Notiz verschwindet für alle, mit denen sie geteilt wurde.',
    deleteBodyTrash: 'Die Notiz wandert in den Papierkorb und lässt sich 30 Tage lang wiederherstellen, bevor sie endgültig gelöscht wird.',
    backlinkOne: '{count} Rückverweis',
    backlinkOther: '{count} Rückverweise',
    backlinksLabel: 'Rückverweise',
    backlinksLoading: 'Rückverweise werden gesucht…',
    backlinksEmpty: 'Noch keine Notiz verweist auf diese Notiz.',
    backlinksFailed: 'Rückverweise konnten nicht geladen werden.',
    backlinksPartial: 'Einige Notizen konnten nicht geprüft werden.',
    backlinksRetry: 'Erneut versuchen',
    untitled: 'Ohne Titel',
    kind: 'Notiz',
    canvas: 'Canvas',
    titlePlaceholder: 'Ohne Titel',
    titleLabel: 'Titel der Notiz',
    bodyLabel: 'Text der Notiz',
    marginLabel: 'Dokumentstand: Version {version}, aktualisiert {date}',
    encryptedTitle: 'Verschlüsselte Notiz',
    encryptedUnavailable: 'Aktualisiere die App, um diese Notiz zu öffnen.',
  },
  pane: {
    label: 'Notizbereich',
    emptyTitle: 'Noch keine Notizen',
    emptyPaneTitle: 'Leerer Bereich',
    emptyHint:
      'Erstelle eine neue Notiz oder importiere einen Obsidian-Vault (.zip oder .md) und mach dort weiter, wo du aufgehört hast.',
    emptyPaneHint:
      'Wähle links eine Notiz aus, dann öffnet sie sich hier. Über die Tableiste kannst du diesen Bereich nach rechts oder unten teilen.',
    createNote: 'Notiz erstellen',
    importVault: 'Vault importieren',
    creating: 'Notiz wird erstellt…',
    loading: 'Wird geladen…',
    resize: 'Größe der Bereiche ändern',
  },
  folder: {
    kind: 'Ordner',
    unnamed: 'Ordner',
    tagsTitle: 'Tags des Ordners',
    tagsLabel: 'Mit Komma oder Leerzeichen trennen (z. B. arbeit, kunden/acme)',
    renameTitle: 'Ordner umbenennen',
    nameLabel: 'Name',
  },
  notice: {
    dismiss: 'Ausblenden',
    bell: 'Hinweis: {text}',
    splitLimit: 'Maximale Anzahl an Bereichen erreicht ({max})',
    exportDone: 'Exportierte Notizen: {count} in {file}, bereit zum Öffnen in Obsidian.',
    exportDoneMissing:
      'Exportierte Notizen: {count} in {file}. In der Datei fehlende Anhänge: {missing}. Diese Links verweisen weiterhin auf die Cloud; exportiere erneut, um es noch einmal zu versuchen.',
    exportDoneSkippedEncrypted:
      'Exportierte Notizen: {count} in {file}. Übersprungene gesperrte verschlüsselte Notizen: {skipped}.',
    exportFailed: 'Der Vault konnte nicht exportiert werden. Prüfe die Verbindung.',
    exportPreparing: 'Notizen werden vorbereitet: {count}…',
    exportProgress: 'Wird vorbereitet… {done}/{total}',
    orderNeedsManual: 'Stelle die Sortierung des Ordners auf „Manuell“, um Notizen zu verschieben.',
    orderNeedsManualFolder: 'Stelle die Sortierung der Liste auf „Manuell“, um Ordner zu verschieben.',
    orderSaveFailed: 'Die Sortierung konnte nicht gespeichert werden. Prüfe die Verbindung.',
    noteCreateFailed: 'Die Notiz konnte nicht erstellt werden. Prüfe die Verbindung.',
    folderCreateFailed: 'Der Ordner konnte nicht erstellt werden. Prüfe die Verbindung.',
    folderDeleteFailed: 'Der Ordner konnte nicht gelöscht werden. Prüfe die Verbindung.',
    noteDeleteFailed: 'Die Notiz konnte nicht gelöscht werden. Prüfe die Verbindung.',
    noteRenameForbidden: 'Du hast keine Berechtigung, diese Notiz umzubenennen.',
    noteRenameFailed: 'Die Notiz konnte nicht umbenannt werden. Prüfe die Verbindung.',
    moveFailed: 'Das Verschieben hat nicht geklappt. Prüfe die Verbindung.',
    moveEncrypted: 'Verschlüsselte Notizen lassen sich noch nicht in einen anderen Ordner verschieben.',
    moveInvalid:
      'Ein Ordner kann nicht in sich selbst verschoben und nicht tiefer als {max} Ebenen verschachtelt werden.',
    importProgress: 'Notizen werden importiert: {done} von {total}',
    importDone: 'Importierte Notizen: {count}.',
    importDoneSkipped: 'Importierte Notizen: {count}. Übersprungen: {details}.',
    importSkippedSystem: 'macOS-Systemdateien ({count})',
    importSkippedAttachments: 'Anhänge ({count}; über 10\u00a0MB, nicht unterstützt oder in keiner Notiz verlinkt)',
    importFailedAttachments: 'Anhänge nicht hochgeladen oder verlinkt ({count})',
    importSkippedLarge: 'Notizen über 250 KB ({count})',
    importSkippedFailed: 'nicht gespeichert ({count})',
    migrateStart: 'Notiztexte werden migriert ({count})…',
    migrateDone: 'Migrierte Notiztexte: {count}.',
    migrateDoneFailed:
      'Migriert: {count}. Fehlgeschlagen: {failed}. Prüfe, ob die Regeln veröffentlicht sind.',
    migrateFailed: 'Die Notiztexte konnten nicht migriert werden.',
    topUpDone: 'Guthaben aufgeladen. Deine wartenden Änderungen werden jetzt synchronisiert.',
    subscribed: 'Abo aktiv. Du kannst jetzt unbegrenzt schreiben.',
  },
  quotaBand: {
    label: 'Synchronisierung durch deinen Tarif pausiert',
    freeExhausted:
      'Du hast die {quota} kostenlosen Änderungen für heute verbraucht. Das Kontingent erneuert sich um {utc} ({local} deiner Zeit), oder du lädst jetzt 1 $ Guthaben auf. Dein Text ist auf diesem Gerät gespeichert und wird gleich danach synchronisiert.',
    payExhausted:
      'Dein Guthaben beträgt 0 $. Es wurde nichts gelöscht: Dein Text ist auf diesem Gerät gespeichert und wird synchronisiert, sobald du Guthaben auflädst.',
    storageOver:
      'Du hast das Speicherlimit von {limit} erreicht. „{note}“ ist die größte Notiz ({size}). Exportiere deine Notizen, um Platz zu schaffen; es wurde nichts gelöscht.',
    storageOverNoNote:
      'Du hast das Speicherlimit von {limit} erreicht. Exportiere deine Notizen, um Platz zu schaffen; es wurde nichts gelöscht.',
    emailUnverified:
      'Bestätige deine E-Mail-Adresse, um die kostenlosen täglichen Änderungen zu nutzen, oder lade Guthaben auf. Dein Text ist auf diesem Gerät gespeichert und wird gleich danach synchronisiert.',
    checkVerified: 'Ich habe sie bestätigt',
    openUsage: 'Nutzung und Guthaben',
    topUp: 'Guthaben aufladen',
    export: 'Vault exportieren',
  },
  auth: {
    title: 'Deine Markdown-Notizen, in Ordnern, geteilt.',
    subtitleBefore: 'In Echtzeit an deinem Obsidian-Vault arbeiten. Was du schreibst, bleibt eine ',
    subtitleAfter: '-Datei.',
    signIn: 'Mit Google anmelden',
    embeddedTitle: 'Google wird diesen Browser ablehnen.',
    embeddedOpenIn: 'Öffne diese Adresse in Chrome oder Safari:',
  },
  sidebar: {
    label: 'Notizen und Ordner',
    newNote: 'Neue Notiz',
    newFolder: 'Neuer Ordner',
    newEncryptedFolder: 'Neuer verschlüsselter Ordner',
    newCanvas: 'Neues Canvas',
    closePanel: 'Seitenleiste schließen',
    hidePanel: 'Seitenleiste ausblenden',
    showPanel: 'Seitenleiste einblenden',
    search: 'Notizen suchen…',
    searchHint: 'Notizen, Canvas, Ordner und Tags suchen (Cmd/Strg+K)',
    account: 'Konto und Einstellungen',
    accountOf: '{name} · Konto und Einstellungen',
    noteActions: 'Aktionen für {title}',
    folderActions: 'Aktionen für {name}',
    tags: 'Tags',
    filterByTag: 'Nach Tag filtern',
    showTags: 'Tags einblenden',
    hideTags: 'Tags ausblenden',
    clearTagFilter: 'Tag-Filter aufheben',
    clearTagFilterShort: 'Filter aufheben',
    syncStatus: 'Sync-Status: {status}',
    empty: 'Leer',
    noNotes: 'Noch keine Notizen.',
    loading: 'Wird geladen…',
    expandFolder: 'Inhalt einblenden',
    collapseFolder: 'Inhalt ausblenden',
    dropTarget: 'Neue Elemente werden hier erstellt',
    dropRoot: 'Nach „Kein Ordner“ verschieben',
    resize: 'Breite der Seitenleiste',
    resizeHint: 'Ziehen, um die Breite zu ändern (Doppelklick setzt sie zurück)',
  },
  rail: {
    openNotes: 'Notizleiste',
    account: 'Konto und Einstellungen',
  },
  tabs: {
    listLabel: 'Geöffnete Dateien',
    closeShort: 'Schließen',
    newNote: 'Neue Notiz',
    splitRight: 'Rechts teilen',
    splitDown: 'Unten teilen',
    closePane: 'Bereich schließen',
    renameOf: '{title} umbenennen',
  },
  mobileBar: {
    label: 'Dokumentleiste',
    previous: 'Vorherige Notiz',
    next: 'Nächste Notiz',
    newNote: 'Neue Notiz',
    openOne: '{count} geöffnete Notiz',
    openMany: '{count} geöffnete Notizen',
    openOther: '{count} geöffnete Notizen',
    search: 'Notizen suchen',
    menu: 'Aktionen für die Notiz',
    switcher: 'Geöffnete Notizen',
    close: '{title} schließen',
    searchPlaceholder: 'Notizen suchen…',
    results: 'Ergebnisse',
    noResults: 'Keine Notiz passt zu „{query}“.',
    resultCount: '{count} Ergebnis',
    resultCountMany: '{count} Ergebnisse',
    resultCountOther: '{count} Ergebnisse',
    inNote: 'In der Notiz',
    clear: 'Suche leeren',
  },
  quickSwitch: {
    title: 'Schnellsuche',
    label: 'Notizen, Canvas, Ordner und Tags suchen',
    placeholder: 'Notizen, Canvas, Ordner, Tags suchen…',
    results: 'Treffer',
    prompt: 'Tippe, um Notizen, Canvas, Ordner und Tags zu suchen.',
    noResults: 'Nichts passt zu „{query}“.',
    canvas: '{title} (Canvas)',
    keys: '↑↓ bewegen · ↵ öffnen · Cmd/Strg+↵ in neuem Tab öffnen · Esc schließen',
    bodyScope: 'Volltext: {loaded} von {total} Notizen, nur die hier geöffneten.',
    bodyAll: 'Volltextsuche in allen Notizen ({total}).',
  },
  paneBar: {
    openNotes: 'Notizen öffnen',
    tagFilterActive: 'Tag-Filter aktiv',
    clearTagFilter: 'Tag-Filter aufheben',
    editingNow: 'Gerade in Bearbeitung',
  },
  desktop: {
    invalidLink: 'Dieser Link funktioniert nicht',
    invalidLinkBody:
      'Öffne die Desktop-App und tippe auf „Sign in with my account“: Der Link wird dort erzeugt, ' +
      'mit dem Port und dem Code dieser Verbindung.',
    missingToken:
      'Das Sitzungstoken konnte nicht gelesen werden. Melde dich ab und wieder an.',
    rejected: 'Die Desktop-App hat die Verbindung abgelehnt ({status}).',
    connected: 'Fertig, Konto verbunden',
    connectedBody:
      'Geh zurück zu FireMD Sync: Die App synchronisiert jetzt mit deinem Konto. Du kannst diesen Tab schließen.',
    connectTitle: 'FireMD Sync verbinden',
    connect: 'App verbinden',
    connectBody:
      'Du verbindest die Desktop-App mit {email}. Die App behält deine Sitzung; ' +
      'auf der Website ändert sich nichts.',
    signIn: 'Mit Google anmelden',
    signInBody:
      'Melde dich mit demselben Konto an, das du auf der Website nutzt. Geh dann zurück zur App, und sie ist verbunden.',
    loading: 'Wird geladen…',
    busy: 'Wird verbunden…',
    retryHint:
      'Wenn dort steht, dass keine Verbindung möglich ist, wurde die App geschlossen oder die Zeit ist abgelaufen: ' +
      'Geh zurück zur App und tippe noch einmal auf „Sign in with my account“.',
  },
  access: {
    restricted: 'Privat',
    linkView: 'Alle mit dem Link können lesen',
    linkEdit: 'Alle mit dem Link können bearbeiten',
  },
  role: {
    owner: 'Eigentümer',
    editor: 'Bearbeiten',
    viewer: 'Nur lesen',
  },
  sync: {
    local: 'Lokal',
    localDetail: 'In diesem Browser gespeichert. Melde dich an, um es in deinem Konto zu behalten.',
    error: 'Sync-Fehler',
    offline: 'Offline',
    saving: 'Wird gespeichert',
    connecting: 'Wird verbunden',
    synced: 'Synchronisiert',
    offlineDetail:
      'Deine Änderungen sind hier gespeichert und werden synchronisiert, sobald du wieder verbunden bist.',
    offlineDetailAtRisk:
      'Deine Änderungen warten in diesem Browser und werden synchronisiert, sobald du wieder verbunden bist. Dieser Browser hat nicht zugesagt, sie zu behalten, wenn der Speicher knapp wird – exportiere die Notiz, um eine Kopie zu haben.',
    unsentOne: '{count} Änderung noch nicht gesendet',
    unsentMany: '{count} Änderungen noch nicht gesendet',
    unsentOther: '{count} Änderungen noch nicht gesendet',
    paused: 'Sync pausiert',
    pausedDetail:
      'Deine Änderungen warten hier. Lade Guthaben auf oder warte auf die Erneuerung, dann werden sie von selbst synchronisiert.',
  },
  theme: {
    obsidiana: { name: 'Violett' },
    nordico: { name: 'Nordisch' },
    niebla: { name: 'Nebel' },
    lino: { name: 'Leinen' },
    salvia: { name: 'Salbei' },
    miel: { name: 'Honig' },
    consola: { name: 'Konsole' },
    pizarra: { name: 'Schiefer' },
    tinta: { name: 'Tinte' },
    bruma: { name: 'Dunst' },
    oliva: { name: 'Olive' },
    tabaco: { name: 'Tabak' },
  },
  sort: {
    manual: 'Manuell',
    name: 'Name (A–Z)',
    created: 'Erstellungsdatum',
    updated: 'Änderungsdatum',
  },
  signIn: {
    blockedReferer:
      'Diese Herkunft ist für den Firebase-API-Schlüssel nicht zugelassen. Füge diesen Port zu den erlaubten Referrern des Schlüssels hinzu (siehe README).',
    popupBlocked: 'Der Browser hat das Google-Fenster blockiert. Erlaube Pop-ups für diese Website.',
    cancelled: 'Das Google-Fenster wurde vor dem Abschluss geschlossen.',
    unsupported: 'Dieser Browser lässt die Anmeldung mit Google nicht zu.',
    automated: 'Das sieht nach einem automatisierten Browser aus. Google blockiert dort die Anmeldung.',
    webview:
      'Du bist im eingebauten Browser einer anderen App. Google blockiert dort die Anmeldung mit Google.',
    electron:
      'Du bist in der Webansicht einer Desktop-App (Electron). Google blockiert dort die Anmeldung mit Google.',
  },
  error: {
    firebaseNotConfigured: 'Firebase ist nicht konfiguriert',
    folderInheritedAcl:
      'Diese Notiz erbt die Berechtigungen ihres Ordners. Ändere den Zugriff am Ordner.',
    emptyAgentName: 'Der Name darf nicht leer sein',
    unnamedAgent: 'Ohne Namen',
    firestoreUnavailable: 'Firestore ist nicht verfügbar.',
    folderNotEmpty:
      'Dieser Ordner enthält noch Notizen, die von anderen Konten geschrieben wurden und nicht herausverschoben werden konnten. Es wurde nichts gelöscht.',
    topUpMinimum: 'Der Mindestbetrag zum Aufladen ist {amount} $.',
    zipUnsupported: 'dieser Browser kann keine ZIP-Dateien entpacken',
    zipInvalid: 'die Datei ist kein gültiges ZIP',
    zipTooManyFiles: 'das ZIP enthält zu viele Dateien ({count})',
    zipTooLarge: 'das ZIP ist zu groß',
    updateTooLarge: 'Die letzte Änderung ist zu groß zum Synchronisieren ({kb} KB)',
    corruptBlockFromPeer: 'Eine beschädigte Änderung von einem anderen Gerät wurde verworfen',
    blockHashMismatch: 'Eine Änderung, die nicht zu ihrer Signatur passt, wurde verworfen',
    signInFailed: 'Die Anmeldung mit Google ist fehlgeschlagen.',
    attachmentTooLarge: '„{name}“ überschreitet das Limit von 10\u00a0MB pro Anhang.',
    attachmentUploadFailed: '„{name}“ konnte nicht hochgeladen werden. Prüfe die Verbindung und versuche es erneut.',
    noPermissionEdit: 'Du hast keine Berechtigung, diese Notiz zu bearbeiten',
    quotaExhausted:
      'Du hast das kostenlose Limit für heute erreicht. Es erneuert sich um 00:00 UTC, oder du lädst 1 $ Guthaben auf. Dein Text bleibt auf diesem Gerät gespeichert.',
    balanceExhausted:
      'Dein Guthaben ist aufgebraucht. Lade Guthaben auf, um diese Notiz weiter zu synchronisieren; dein Text bleibt auf diesem Gerät gespeichert.',
    emailUnverified:
      'Bestätige deine E-Mail-Adresse, um die kostenlosen täglichen Änderungen zu nutzen, oder lade Guthaben auf. Dein Text bleibt auf diesem Gerät gespeichert.',
    storageOver:
      'Du hast das Speicherlimit von 100 MB erreicht. Exportiere deine Notizen, um Platz zu schaffen; es wurde nichts gelöscht.',
  },
  property: {
    text: 'Text',
    number: 'Zahl',
    date: 'Datum',
    checkbox: 'Ja/Nein',
    list: 'Liste',
    yes: 'ja',
    no: 'nein',
    remove: '{key} entfernen',
    namePlaceholder: 'Name',
    nameLabel: 'Name der Eigenschaft',
    typeLabel: 'Typ der neuen Eigenschaft',
    valuePlaceholder: 'Wert',
    valueLabel: 'Wert der neuen Eigenschaft',
    addLabel: 'Eigenschaft hinzufügen',
    valueOf: 'Wert von {key}',
    typeOf: 'Typ von {key}',
  },
  crash: {
    title: 'Etwas ist schiefgelaufen',
    body: 'Der Fehler wurde gemeldet. Lade die Seite neu: Deine Notizen sind auf dem Server gespeichert und du landest wieder in deiner Sitzung.',
    reload: 'Neu laden',
  },
  menu: {
    label: 'Menü',
    search: 'Suchen…',
    clearSearch: 'Suche leeren',
    noResults: 'Keine Ergebnisse',
    note: {
      permissions: 'Berechtigungen',
      share: 'Teilen',
      moveUp: 'Nach oben',
      moveDown: 'Nach unten',
      move: 'Verschieben',
      export: 'Exportieren',
      delete: 'Löschen',
    },
    folder: {
      newNote: 'Neue Notiz',
      newFolder: 'Neuer Ordner',
      newEncryptedFolder: 'Verschl. Ordner',
      encrypt: 'Ordner verschl.…',
      resumeEncrypt: 'Verschl. weiter…',
      decrypt: 'Ordner entschl.…',
      rename: 'Umbenennen',
      tags: 'Tags',
      sort: 'Sortierung',
      moveUp: 'Nach oben',
      moveDown: 'Nach unten',
      share: 'Teilen',
      delete: 'Löschen',
      deleteTitle: 'Ordner „{name}“ löschen?',
      deleteBody: 'Seine Notizen kehren in die Hauptliste zurück und werden privat.',
    },
  },
  settings: {
    heading: 'Einstellungen',
    sections: 'Einstellungsbereiche',
    back: 'Zurück zu den Einstellungen',
    version: 'FireMD {version}',
    tabs: {
      account: 'Konto',
      appearance: 'Darstellung',
      language: 'Sprache',
      order: 'Sortierung',
      usage: 'Nutzung',
      team: 'Team',
      agents: 'Agenten & Sync',
      vault: 'Vault',
    },
    hints: {
      appearance: 'Design und Schriften',
      language: 'Die Sprache der Oberfläche',
      order: 'Wie die Hauptliste sortiert ist',
      usage: 'Kosten, Guthaben und Diagnose',
      team: 'Tarif, Plätze und wer zahlt',
      agents: 'Agenten und die Desktop-Apps',
      vault: 'Notizen exportieren oder importieren',
    },
    account: {
      signedIn:
        'Deine Notizen werden auf jedem Gerät, auf dem du dich anmeldest, mit diesem Konto synchronisiert.',
      reveal: 'Klicken, um {field} anzuzeigen',
      fields: {
        name: 'den Namen',
        email: 'die E-Mail-Adresse',
      },
      facts: {
        notes: 'Notizen',
        folders: 'Ordner',
        free: 'Kostenloser Tarif',
        plan: 'Monatsabo',
        admin: 'Admin',
        guest: 'Dieser Browser',
      },
      guest:
        'Nicht angemeldet. Deine Notizen liegen in diesem Browser; melde dich an, um sie in deinem Konto zu behalten.',
      signIn: 'Anmelden',
      signOut: 'Abmelden',
    },
    order: {
      hint: 'Gilt für die Liste außerhalb von Ordnern. Jeder Ordner behält seine eigene Sortierung.',
    },
    vault: {
      export: 'Alles exportieren',
      import: 'Notizen importieren',
      hint: 'Der Export lädt eine .zip mit deinen Notizen und Ordnern herunter. Der Import liest Markdown, .canvas und Obsidian-Vaults.',
    },
    language: {
      label: 'Sprache der Oberfläche',
      hint: 'In diesem Browser gespeichert. Oberfläche, Datumsangaben und Zahlen ändern sich sofort; deine Notizen werden nicht übersetzt.',
    },
  },
  share: {
    copyFailed: 'Der Link konnte nicht kopiert werden',
    inheritsPermission: 'Diese Notiz erbt die Berechtigungen ihres Ordners.',
    alreadyHasAccess: 'Diese Person hat bereits Zugriff.',
    noEncryptionKey: 'Diese Person hat die Verschlüsselung noch nicht eingerichtet.',
    memberKeyMissing:
      'Der Ordnerschlüssel kann nicht geändert werden: {name} hat keinen Verschlüsselungsschlüssel veröffentlicht. Es wurde niemand entfernt.',
    keyChangedTitle: 'Öffentlicher Schlüssel von {name} geändert',
    keyChangedBody: 'Fixiert: {oldKey} – Neu: {newKey}. Vor der Freigabe prüfen.',
    cancel: 'Abbrechen',
    trustAndGrant: 'Neuem Schlüssel vertrauen & teilen',
    heading: '{kind} „{name}“ teilen',
    folder: 'Ordner',
    note: 'Notiz',
    close: 'Schließen',
    restrictedHint: 'Nur die Personen in der Liste.',
    linkViewHint: 'Alle mit dem Link können lesen, niemand kann schreiben.',
    linkEditHint: 'Alle mit dem Link können in Echtzeit bearbeiten.',
    linkLabel: 'Link zum Teilen',
    copy: 'Kopieren',
    copied: 'Kopiert',
    members: 'Personen mit Zugriff',
    you: 'du',
    roleOf: 'Berechtigung für {name}',
    removeAccess: 'Zugriff für {name} entfernen',
    addByEmail: 'Person per E-Mail hinzufügen',
    newPersonRole: 'Berechtigung für die neue Person',
    add: 'Hinzufügen',
    rolesHelp:
      '„Nur lesen“: kann öffnen und ansehen. „Bearbeiten“: kann ändern und in geteilten Notizen auch in Echtzeit schreiben.',
    inheritedBox:
      'Diese Notiz erbt die Berechtigungen des Ordners „{folder}“. Teile den Ordner, um zu ändern, wer sie lesen oder bearbeiten kann.',
    shareFolder: 'Ordner teilen',
    folderInherits:
      'Notizen in diesem Ordner erben diese Berechtigungen. Teile den Link einer Notiz, damit jemand sie öffnen und bearbeiten kann.',
    noAccount:
      'Diese Person muss sich mindestens einmal mit Google anmelden, bevor sie hinzugefügt werden kann.',
    emailPlaceholder: 'name@example.com',
  },
  team: {
    heading: 'Team',
    planName: 'Team-Abo',
    price: '12 $/Monat für bis zu 5 Personen',
    seats: '{used} von {max} Plätzen',
    seatsFull: 'Alle 5 Plätze sind belegt.',
    seatsFullHint: 'Entziehe einen Platz, um jemand anderen einzuladen.',
    owner: 'Eigentümer',
    member: 'Mitglied',
    you: 'Du',
    addLabel: 'Per E-Mail einladen',
    addPlaceholder: 'name@example.com',
    add: 'Einladen',
    revoke: 'Entziehen',
    revokeHint:
      'Der Platz wird sofort frei. Der Zugriff auf einzeln geteilte Notizen bleibt der Person erhalten.',
    activate: 'Team-Abo aktivieren',
    activating: 'Bezahlseite wird geöffnet…',
    active: 'Aktiv',
    pastDue: 'Zahlung fehlgeschlagen',
    canceled: 'Gekündigt',
    notActive: 'Nicht aktiv',
    renews: 'Verlängert sich am {date}',
    create: 'Team erstellen',
    createHint:
      'Eine Person zahlt für bis zu 5 Personen. Pauschal 12 $/Monat, keine Kosten pro Person.',
    memberOf:
      'Du bist Mitglied dieses Teams. Die Nutzung aller Mitglieder zahlt das Eigentümerkonto.',
    noTeam: 'Noch kein Team.',
    noAccount: 'Kein Konto verwendet diese E-Mail-Adresse.',
    alreadyMember: 'Diese Person hat bereits einen Platz.',
    checkoutUnavailable: 'Die Bezahlung ist in diesem Build nicht konfiguriert.',
    error: {
      teamMissing: 'Das Team existiert noch nicht.',
      invalidUid: 'Dieses Konto kann nicht eingeladen werden.',
      alreadyMember: 'Diese Person hat bereits einen Platz.',
      seatLimit: 'Das Abo umfasst 5 Plätze. Entziehe einen, um jemand anderen einzuladen.',
      notMember: 'Diese Person hat keinen Platz.',
      ownerSeat: 'Der Platz des Eigentümerkontos kann nicht entzogen werden.',
      forbidden: 'Nur das Eigentümerkonto kann Plätze verwalten.',
    },
  },
  common: {
    close: 'Schließen',
    cancel: 'Abbrechen',
    save: 'Speichern',
    delete: 'Löschen',
    deleting: 'Wird gelöscht…',
    working: 'Einen Moment…',
    loading: 'Wird geladen…',
  },
  account: {
    label: 'Konto',
    guest: 'Gast',
    guestSubtitle: 'Kein Konto · Daten in diesem Browser',
  },
  canvas: {
    attachmentMissing: 'Anhang nicht gespeichert',
    noteMissing: 'Notiz nicht gefunden',
    surfaceLabel: 'Canvas',
    toolbar: {
      delete: 'Löschen',
      alignLeft: 'Links ausrichten',
      alignRight: 'Rechts ausrichten',
      alignTop: 'Oben ausrichten',
      alignBottom: 'Unten ausrichten',
      zoomToSelection: 'Auf Auswahl zoomen',
      label: 'Beschriftung',
      direction: 'Richtung',
      deleteEdge: 'Verbindung löschen',
      edgeLabel: 'Beschriftung der Verbindung',
    },
    colour: {
      red: 'Rot',
      orange: 'Orange',
      yellow: 'Gelb',
      green: 'Grün',
      cyan: 'Cyan',
      violet: 'Violett',
      other: 'Eigene',
    },
    menu: {
      colour: 'Farbe',
      noColour: 'Keine',
      snap: 'Einrasten',
      readOnly: 'Nur lesen',
      fit: 'Einpassen',
      settings: 'Einstellungen',
      canvas: 'Canvas',
      newCard: 'Karte',
      newGroup: 'Gruppe',
      addNote: 'Notiz',
      addNoteTitle: 'Notiz hinzufügen',
      searchNote: 'Suchen…',
      noNotes: 'Keine Notizen',
      noNotesHint: 'Erstelle zuerst eine Notiz',
      edgeLabel: 'Beschriftung',
      noDirection: 'Keine',
      oneWay: 'Einseitig',
      bothWays: 'Beidseitig',
      removeEdge: 'Entfernen',
      edgeTitle: 'Verbindung',
      edit: 'Bearbeiten',
      renameGroup: 'Umbenennen',
      openNote: 'Öffnen',
      openLink: 'Öffnen',
      duplicate: 'Duplizieren',
      delete: 'Löschen',
      group: 'Gruppe',
      card: 'Karte',
    },
    zoomIn: 'Vergrößern',
    zoomOut: 'Verkleinern',
    fitToScreen: 'An Bildschirm anpassen (Umschalt+1)',
    emptyTitle: 'Leeres Canvas',
    emptyHint: 'Doppelklicke für eine Karte oder ziehe eine Notiz aus der Seitenleiste hierher.',
    emptyCard: 'Leere Karte',
    tooLarge:
      'Das Canvas hat das Limit von {max} Zeichen überschritten: Die letzten Änderungen werden nicht gespeichert. Lösche Karten oder kürze ihren Text und exportiere die Datei, damit nichts verloren geht.',
    dragToConnect: 'Zum Verbinden ziehen',
    edit: 'Bearbeiten',
    centre: 'Zentrieren',
    centreVertical: 'Vertikal zentrieren',
    newCard: 'Neue Karte',
    addNote: 'Notiz hinzufügen',
    newGroup: 'Neue Gruppe',
    settings: 'Canvas-Einstellungen',
  },
  usage: {
    heading: 'Kontonutzung',
    todayCharge: 'Kosten heute',
    badge: { admin: 'Admin', prepaid: 'Prepaid', subscribed: 'Abo' },
    quota: {
      admin: 'Kontingent (Admin)',
      daily: 'Tageskontingent',
      over: 'Kontingent überschritten',
      near: 'Fast am Limit',
      used: '{percent} % genutzt',
      left: '{percent} % übrig',
    },
    meter: {
      direction: 'Was die Balken zeigen',
      used: 'Genutzt',
      left: 'Übrig',
    },
    /** Jede Zeile des Kontingents benennt, was sie zählt. */
    scope: {
      storage: 'Deine Notizen und Anhänge',
      human: 'Blöcke und Absätze, die du im Editor speicherst',
      agent: 'CLI-Befehle und Aufrufe von MCP-Werkzeugen',
    },
    remaining: {
      label: 'Schreibvorgänge heute übrig',
      noCap: 'Dein Abo deckt dein Schreiben ohne Tageslimit ab.',
      admin: 'Für dieses Konto gibt es keine Kontingentgrenze.',
      agents: '{left} Agentenvorgänge heute übrig',
    },
    renewal: {
      now: 'Wird jetzt erneuert',
      momentarily: 'Wird gleich erneuert',
      in: 'Wird in {duration} erneuert',
      at: '{utc} ({local} deine Zeit)',
    },
    duration: {
      hours: '{hours} Std. {minutes} Min.',
      hoursOnly: '{hours} Std.',
      minutes: '{minutes} Min.',
      seconds: '{seconds} Sek.',
    },
    wall: {
      soft: 'Du bist bei {percent} % des heutigen Schreibkontingents: {left} übrig. Es wird um {utc} ({local} deine Zeit) erneuert.',
      heaviest: 'Die schwersten Notizen:',
      balance: 'Dein Guthaben: {amount}',
    },
    cost: {
      title: 'Kosten heute: {amount}',
      none: 'Heute keine Kosten: Deine gesamte Nutzung liegt im Kontingent.',
      margin: 'Enthält {amount} App-Marge.',
      writes: 'Schreibzugriffe',
      reads: 'Lesezugriffe',
      deletes: 'Löschvorgänge',
      storage: 'Speicher',
      pitr: 'Zeitpunktgenaue Wiederherstellung',
      backup: 'Backups',
      egress: 'Übertragung',
    },
    storage: 'Speicher',
    operations: 'Vorgänge',
    humanOps: 'Dein Schreiben',
    agentOps: 'Agenten',
    unlimited: 'Unbegrenzt',
    quotaAdminHint:
      'Admin-Konto: keine Kontingentgrenze und keine Kosten. Deine Daten lesen kannst du immer.',
    quotaHint:
      'Das Kontingent erneuert sich täglich. Es umfasst {storage} Speicher sowie täglich {human} Schreibvorgänge und {agent} Agentenvorgänge, getrennt gezählt, damit ein Agent dein Schreibkontingent nicht aufbrauchen kann. Echtzeit ist kostenpflichtig; kostenlos bearbeitest du im vereinfachten Modus.',
    rules: {
      reads: 'Deine eigenen Notizen zu lesen kostet nie etwas, auch wenn das Kontingent verbraucht ist.',
      agents:
        'Deine Agenten nutzen dasselbe Tageskontingent: {agent} Vorgänge pro Tag, und sie verbrauchen nie deine {human} Schreibvorgänge.',
      realtime:
        'Echtzeit-Zusammenarbeit ist der bezahlte Modus: Im kostenlosen Plan bearbeitest du im vereinfachten Modus, ohne Präsenz.',
    },
    chargeTitle: 'Kosten heute im Detail',
    chargeServerHint:
      'Der Server hat heute {used} von {quota} Vorgängen gezählt; die Kosten oben werden vom Guthaben abgezogen.',
    chargeHint:
      'Du zahlst nur die Nutzung über dem Tageskontingent. Nutzung innerhalb des Kontingents ist kostenlos.',
    group: { content: 'Inhalt', sync: 'Synchronisierung', server: 'Server', origin: 'Heute, nach Herkunft' },
    stat: {
      notes: 'Notizen',
      folders: 'Ordner',
      storage: 'Speicher',
      writes: 'Schreibzugriffe',
      reads: 'Lesezugriffe',
      deletes: 'Löschvorgänge',
      sent: 'Gesendet',
      received: 'Empfangen',
      countedOps: 'Gezählte Vorgänge',
      ownEdits: 'Eigene Bearbeitungen',
      agentRuns: 'Agentenläufe',
      syncEvents: 'Echtzeit-Ereignisse',
    },
    tabs: {
      usage: 'Nutzung',
      balance: 'Guthaben',
      diagnostics: 'Diagnose',
    },
    diagnostics: {
      title: 'Dieser Tab',
      heap: 'Genutzter Heap',
      heapUnavailable: 'in diesem Browser nicht verfügbar',
      heapOf: 'von {limit}',
      domNodes: 'DOM-Knoten',
      openNotes: 'Geöffnete Notizen (Yjs-Sitzung)',
      pendingBodies: 'Nicht migrierte Notiztexte',
      pendingNone: 'keine',
      pendingListed: '{count} · {size} in der Liste',
      cache: 'Browser-Cache',
      cacheUnavailable: 'nicht verfügbar',
      persistence: 'Lokaler Entwurf',
      persistenceGranted: 'wird von diesem Browser behalten',
      persistenceDefault: 'löschbar (noch nicht angefragt)',
      persistenceDenied: 'löschbar (vom Browser abgelehnt)',
      migrate: 'Notiztexte jetzt migrieren',
      refresh: 'Aktualisieren',
    },
    balance: {
      title: 'Prepaid-Guthaben',
      notLoaded: 'Nicht geladen',
      notLoadedHint:
        'Das Guthaben kommt mit den Kontodaten. Wenn es leer bleibt, prüfe die Verbindung ' +
        'und öffne diesen Dialog noch einmal.',
      available: 'Verfügbares Guthaben',
      lowWarning:
        'Dein Guthaben liegt unter {amount}. Lade es auf, um weiter zu synchronisieren, wenn das kostenlose Tageskontingent verbraucht ist; dein Text bleibt auf diesem Gerät gespeichert.',
      model: 'Modell',
      modelAdmin: 'Admin (keine Kosten)',
      modelPrepaid: 'Tägliche Prepaid-Nutzung',
      modelSubscribed: 'Monatsabo',
      today: 'Kosten heute',
    },
    plan: {
      title: 'Monatsabo',
      price: '{price} / Monat',
      none: '5 $ im Monat decken dein eigenes Schreiben, die Zusammenarbeit in Echtzeit und die Desktop-Synchronisierung ab, ohne Tageslimit und ohne Aufladen. Agenten bleiben Prepaid und werden pro Vorgang berechnet.',
      subscribe: 'Für {price}/Monat abonnieren',
      manage: 'Abo verwalten',
      activeUntil: 'Aktiv bis {date}',
      renews:
        'Verlängert sich jeden Monat. Du kannst jederzeit kündigen; das Abo bleibt bis zum Ende des Zeitraums aktiv.',
      grace:
        'Die letzte Zahlung ist fehlgeschlagen. Dein Abo bleibt bis {date} aktiv: Aktualisiere die Karte, um es zu behalten.',
      cancelled:
        'Gekündigt. Dein Abo bleibt bis {date} aktiv, danach gilt wieder das kostenlose Tageskontingent.',
      expired: 'Das Abo endete am {date}. Für dich gilt wieder das kostenlose Tageskontingent.',
      expiry:
        'Wenn das Abo endet, wird nichts gelöscht: Lesen und Exportieren bleiben möglich, und fürs Schreiben gilt wieder das kostenlose Tageskontingent ({storage}, täglich {human} Schreibvorgänge).',
      unavailable: 'Abos sind verfügbar, sobald Kartenzahlungen in diesem Build aktiviert sind.',
      state: {
        active: 'Aktiv',
        grace: 'Zahlung fehlgeschlagen',
        cancelled: 'Gekündigt',
        expired: 'Beendet',
      },
    },
    topUp: {
      pack: '{amount} aufladen',
      other: 'Anderer Betrag',
      submit: 'Aufladen',
      hint: 'Das Guthaben verfällt nach 24 Monaten. Die Kosten werden täglich vom Guthaben abgezogen und betreffen nur die Nutzung über dem Tageskontingent; Admin-Konten zahlen nichts. Du kannst jeden Betrag zwischen {min} und {max} aufladen: Das Guthaben wird gutgeschrieben, wenn die Zahlung bestätigt ist.',
      range: 'Der Betrag muss zwischen {min} und {max} liegen.',
      requested:
        'Anfrage über {amount} gesendet. Der Betrag wird gutgeschrieben, sobald die Zahlung bestätigt ist.',
    },
    footer:
      'Berechnet mit den öffentlichen Preisen von Firestore Standard (USA): {reads}/100.000 Lesezugriffe, {writes}/100.000 Schreibzugriffe und {deletes}/100.000 Löschvorgänge. Die Kosten gelten für den laufenden Kalendertag: Nutzung über dem Tageskontingent, einschließlich App-Marge. Der Speicher enthält PITR und Backup, anteilig nach gespeicherten Bytes. Der Server misst, was berechnet wird. Kartenzahlungen wickelt Polar ab.',
  },
  renameTag: {
    heading: 'Tag umbenennen',
    from: 'Aktuelles Tag',
    to: 'Neues Tag (vorhandene werden zusammengeführt)',
    hint:
      'Notizen, die du bearbeiten kannst, werden umgeschrieben. Notizen ohne Schreibzugriff bleiben, wie sie sind.',
    submit: 'Umbenennen',
  },
  agents: {
    heading: 'Verbundene Agenten',
    intro:
      'Jede CLI-Sitzung, die sich mit deinem Konto anmeldet, erscheint hier. Benenne sie in der App oder mit `firemd name` um; die ID ändert sich nie. Die Anleitung für Agenten findest du unter',
    giveTitle: 'Gib das deinem Agenten',
    giveHelp:
      'Kopiere den Prompt und füge ihn bei deinem Agenten ein. Er liest die Anleitung und fragt dich nur nach dem, was er nicht selbst herausfinden kann.',
    copyPrompt: 'Prompt kopieren',
    copied: 'Kopiert',
    copyFailed: 'Kopieren fehlgeschlagen. Markiere den Text und kopiere ihn von Hand.',
    syncTitle: 'Desktop-Apps',
    syncApp:
      'Möchtest du deine Notizen ohne Agenten mit einem lokalen Ordner synchronisieren, auf dem Computer oder dem Smartphone?',
    syncAppLink: 'Desktop-Apps herunterladen',
    listError:
      'Die Liste konnte nicht geladen werden: {message}. Wenn du die App gerade aktualisiert hast, sind die neuen Regeln noch nicht veröffentlicht.',
    empty:
      'Noch keine Agenten. Installiere die CLI und führe `firemd login` aus: Der Agent registriert sich selbst.',
    never: 'nie verwendet',
    justNow: 'gerade eben',
    minutesAgo: 'vor {count} Min.',
    hoursAgo: 'vor {count} Std.',
    yesterday: 'gestern',
    daysAgo: 'vor {count} Tagen',
    nameOf: 'Name von {name}',
    saveName: 'Namen speichern',
    renameOf: '{name} umbenennen',
    anonTitle: 'Anonymen Agenten verknüpfen (optional)',
    anonHelp:
      '`firemd login --agent` erstellt ein eigenes Konto, statt deines zu verwenden. Dieses Konto sieht nur den Ordner, den du ihm gibst, und du kannst ihm den Zugriff unter „Teilen“ wieder entziehen.',
    uidLabel: 'uid des Agenten (aus `firemd whoami`)',
    uidPlaceholder: 'z. B. Xk2mQ9vT4bLpR7sN1cZ8hJ3dF5gA',
    uidInvalid: 'Die uid hat 28 Zeichen. Kopiere sie aus `firemd whoami`.',
    pickFolder: 'Ordner auswählen',
    folder: 'Ordner',
    role: 'Berechtigung des Agenten',
    createFolderFirst: '(erstelle zuerst einen Ordner)',
    linked: 'Fertig: Der Agent kann „{folder}“ jetzt {action}.',
    actionEdit: 'bearbeiten',
    actionRead: 'lesen',
    link: 'Verknüpfen',
  },
  sortDialog: {
    heading: '„{name}“ sortieren',
    inheritHint:
      'Ordner, die in diesem erstellt werden, erben die Sortierung, außer du gibst ihnen eine eigene.',
    manualHint: 'Verschiebe Ordner und Notizen mit „Nach oben“ und „Nach unten“.',
    updatedHint: 'Neueste zuerst.',
    createdHint: 'Älteste zuerst.',
    nameHint: 'Von A bis Z.',
  },
  move: {
    heading: '„{name}“ verschieben',
    hint: 'Nach dem Verschieben gelten für die Notiz die Berechtigungen des Zielordners.',
    noFolder: 'Kein Ordner',
    noFolderHint: 'Nur du',
    folder: 'Ordner',
    empty: 'Du hast noch keine Ordner.',
  },
  themeDialog: {
    heading: 'Darstellung',
    presets: 'Fertige Designs',
    presetsGroup: 'Designs',
    tabColors: 'Farben',
    tabTypeface: 'Schrift',
    typefaceNote: 'Notiztext',
    typefaceUi: 'Oberfläche',
    typefaceSans: 'Serifenlos',
    typefaceSerif: 'Serifen',
    typefaceOldStyle: 'Klassisch',
    typefaceHybrid: 'Hybrid',
    typefaceMono: 'Mono',
    mix: 'Mischen',
    mixHint: 'Nimm den Hintergrund aus einem Design und den Akzent aus einem anderen.',
    advanced: 'Erweitert',
    advancedHint:
      'Alles, was du nicht anfasst, wird neu berechnet, damit Text, Rahmen und Warnungen lesbar bleiben. Die andere Darstellung (hell oder dunkel) entsteht aus demselben Design.',
    clearOverrides: 'Meine Farbanpassungen löschen',
    reset: '„{name}“ zurücksetzen',
    background: 'Hintergrund',
    backgroundHint: 'Die Grundfarbe der Leisten und der Liste.',
    accent: 'Akzent',
    accentHint: 'Auswahl, Links und Schaltflächen.',
    tokenLabels: {
      bg: 'Allgemeiner Hintergrund',
      bg2: 'Leisten',
      bg3: 'Spuren und Felder',
      page: 'Notizblatt',
      text: 'Text',
      muted: 'Sekundärer Text',
      border: 'Rahmen',
      accent: 'Akzent',
      accentInk: 'Akzent im Text',
      accentSolid: 'Gefüllte Schaltflächen',
      danger: 'Fehler',
      success: 'Bestätigungen',
      warning: 'Warnungen',
    },
    tokenHints: {
      bg2: 'Liste in der Seitenleiste, Leisten und Karten.',
      bg3: 'Aktive Zeilen, Felder und Tabs.',
      page: 'Das Blatt, auf dem du schreibst.',
      text: 'Titel und Absätze.',
      muted: 'Datumsangaben, Hinweise und abgeblendete Tags.',
      border: 'Trennlinien und Umrisse.',
      accent: 'Auswahl, Fokus und Links.',
      accentInk: 'Der Akzent, wenn er Text ist.',
      accentSolid: 'Der Akzent als Füllung, mit weißem Text.',
      danger: 'Löschen, Fehler und Verbindungsprobleme.',
      success: 'Gespeichertes und Bestätigungen.',
      warning: 'Warnungen und Limits.',
    },
    families: {
      surfaces: 'Flächen',
      text: 'Text',
      borders: 'Rahmen',
      accent: 'Akzent',
      states: 'Zustände',
    },
    resetToken: 'Ursprüngliche Farbe wiederherstellen: {label}',
    resetTokenShort: 'Original wiederherstellen',
    suggested: 'Vorgeschlagene Farben: {label}',
  },
  editor: {
    connecting: 'Wird verbunden…',
    readOnly: 'Nur lesen',
    toolbar: 'Format',
    heading1: 'Überschrift 1',
    heading2: 'Überschrift 2',
    bold: 'Fett',
    italic: 'Kursiv',
    list: 'Liste',
    quote: 'Zitat',
    openWikilinkHint: 'Cmd/Strg+Klick oder Cmd/Strg+Eingabe öffnet „{target}“',
  },
  drop: {
    left: 'Links teilen',
    right: 'Rechts teilen',
    top: 'Oben teilen',
    down: 'Unten teilen',
    center: 'Hierher verschieben',
  },
  crumbs: {
    folderOf: 'Ordner der Notiz',
  },
  guest: {
    welcomeTitle: 'Willkommen bei FireMD',
    welcomeBody:
      'FireMD ist ein kollaborativer Markdown-Editor in Echtzeit: Notizen, die sich wie ' +
      'Dateien verhalten, nicht wie ein proprietäres Dokument. Was du hier schreibst, bleibt in ' +
      'diesem Browser, bis du dich anmeldest.\n\n' +
      '**Was es kann**\n\n' +
      '- **Zusammenarbeit**: Zwei Personen schreiben im selben Absatz, ohne sich in die Quere zu kommen (CRDT). Cursor und Auswahl sind für alle sichtbar.\n' +
      '- **Ordner und Berechtigungen**: Eigentümer, Bearbeiten, Nur lesen – pro Ordner und pro Notiz. Entzogener Zugriff endet sofort.\n' +
      '- **Agenten, zu deinen Bedingungen**: `firemd ls`, `firemd cat`, `firemd patch --etag …` und ein MCP-Server, mit genau den Berechtigungen, die du erteilst.\n' +
      '- **Portabel**: Dein Markdown bleibt Markdown. Überschriften, Listen, Tabellen, Codeblöcke, Eigenschaften. Exportiere den Vault, wann immer du willst, sobald du angemeldet bist (kostenlos).\n\n' +
      '**Für wen es ist**\n\n' +
      'Für Menschen, die schon in Markdown schreiben, für kleine Teams mit einem gemeinsamen Notizordner und ' +
      'für alle, die einen Agenten an ihren Notizen arbeiten lassen wollen, ohne ein Konto ' +
      'aus der Hand zu geben. Es ist eine Web-App, und Notizen, die du schon geöffnet hast, ' +
      'funktionieren auch offline.\n\n' +
      '**Was es kostet**\n\n' +
      'Kostenlos sind 100 MB Speicher sowie täglich 6.000 Schreibvorgänge und 700 Agentenvorgänge, ' +
      'ganz ohne Karte. Darüber hinaus zahlst du aus einem Prepaid-Guthaben, das du in Paketen zu ' +
      '5 oder 20 Dollar kaufst, zu veröffentlichten Stückpreisen. Ein Abo gibt es nicht.\n\n' +
      '**Wo du mehr erfährst**\n\n' +
      '- Tarife und Stückpreise: `/pricing`\n' +
      '- Die Anleitung für Agenten, CLI und MCP-Server: `/agent.md`\n' +
      '- Nutzungsbedingungen, Datenschutz und Erstattungen: `/terms`, `/privacy`, `/refund`\n\n' +
      'Melde dich über das Zahnradmenü an, um diese Notizen in deinem Konto zu behalten und zu teilen. ' +
      'Du kannst diese Notiz jederzeit löschen; das kostenlose Kontingent gehört dir so oder so.',
    storeSaved: 'In deinem Konto gespeichert – Notizen: {notes}, Ordner: {folders}.',
    storeSaveFailed:
      'Dein lokaler Arbeitsbereich konnte nicht gespeichert werden. Er ist weiterhin in diesem Browser.',
    save: 'In meinem Konto speichern',
    signIn: 'Mit Google anmelden',
    dialogTitle: 'Entwurf speichern?',
    dialogBody:
      'Das hast du vor der Anmeldung geschrieben. Speichere es in deinem Konto, um es zu behalten und zu teilen.',
    dialogKeep: 'In meinem Konto speichern',
    dialogDiscard: 'Verwerfen',
    saved: 'Entwurf in deinem Konto gespeichert.',
    saveFailed: 'Der Entwurf konnte nicht gespeichert werden. Versuch es noch einmal.',
    localBadge: 'Lokal',
  },
  firstVisit: {
    label: 'Über FireMD',
    name: 'FireMD – gemeinsame Markdown-Notizen',
    tagline: 'Ordner, Berechtigungen und ein Agent, der damit arbeiten kann.',
    tour: 'Was ist das?',
    pricing: 'Preise',
    dismiss: 'Ausblenden',
  },
  gate: {
    importTitle: 'Melde dich an, um deine Notizen zu importieren',
    exportTitle: 'Melde dich an, um deine Notizen zu exportieren',
    body:
      'Beim Import und Export läuft ein ganzer Vault über den Server, deshalb brauchst du dafür ein Konto. Die Anmeldung mit Google ist kostenlos, dauert einen Klick und verlangt keine Karte.',
    freeQuota:
      'Das kostenlose Kontingent ist großzügig: {storage} Speicher sowie täglich {human} Schreibvorgänge und {agent} Agentenvorgänge, ohne Abo.',
    notNow: 'Nicht jetzt',
  },
  autocomplete: {
    wikilinks: 'Notiz verlinken',
    tags: 'Tag einfügen',
    createNote: 'Erstellen',
  },
  trash: {
    title: 'Papierkorb',
    openAria: 'Papierkorb öffnen ({count} Notizen)',
    retentionHint: 'Gelöschte Notizen bleiben {days} Tage hier, bevor sie endgültig entfernt werden.',
    empty: 'Der Papierkorb ist leer.',
    daysLeftOne: 'Wird in {count} Tag gelöscht',
    daysLeftOther: 'Wird in {count} Tagen gelöscht',
    restore: 'Wiederherstellen',
    restoreAria: '„{title}“ wiederherstellen',
    deleteForever: 'Endgültig löschen',
    deleteForeverAria: '„{title}“ endgültig löschen',
    emptyAction: 'Papierkorb leeren',
    emptying: 'Wird geleert…',
    close: 'Schließen',
  },
  convertFolder: {
    encryptTitle: '„{name}“ verschlüsseln',
    resumeTitle: 'Verschlüsselung von „{name}“ fortsetzen',
    decryptTitle: '„{name}“ entschlüsseln',
    encryptBody:
      'Verschlüsselt Notizen einzeln und löscht ältere Klartext-Layouts. Du kannst jederzeit pausieren und fortsetzen. Mit {days} Tagen PITR und Backups ist dieser Ordner ab {date} vollständig verschlüsselt.',
    decryptBody:
      'Entschlüsselt Notizen einzeln zurück in Klartext und entfernt die Verschlüsselung vom Ordner.',
    encryptAction: 'Ordner verschlüsseln',
    resumeAction: 'Verschlüsselung fortsetzen',
    decryptAction: 'Ordner entschlüsseln',
    stop: 'Stopp',
    done: 'Fertig',
    progress: 'Konvertiere Notiz {done} von {total}…',
    paused: 'Nach {count} Notizen pausiert. Keine Daten verloren.',
    encryptDone: '{count} Notizen konvertiert. Vollständig verschlüsselt ab {date}.',
    decryptDone: '{count} Notizen wieder in Klartext konvertiert.',
  },
}
