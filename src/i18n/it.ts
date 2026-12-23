/**
 * Italian catalogue (it-IT). Loaded only when the chosen language is `it`
 * (`import()` inside `LOADERS`), so it never enters the boot chunk.
 *
 * Review: reviewed by the author (claude-opus-5-6, issue #32), string by string
 * against `en.ts` and on the rendered surfaces. No native speaker has read it
 * yet; whoever does should replace this line with their name.
 *
 * Glossary, decided once and identical in menus, `aria-label` and `title`:
 * - note → nota · folder → cartella · tag → etichetta · property → proprietà
 * - agent → agente · seat → posto · balance → saldo · credit → credito
 * - pane (a split of the workspace) → riquadro · side panel → pannello · tab → scheda
 * - top up → ricaricare · usage → utilizzo · storage → spazio (di archiviazione)
 * - roles → Proprietario, Modifica, Lettura: "Può modificare" does not fit the role
 *   selector of a member row at 320px
 * - connection (canvas) → collegamento, and its label → testo, because
 *   "etichetta" is already the tag; a shared link is always "link"
 * - sync → sincronizzazione ("sync" only in a settings tab, where the full word
 *   does not fit)
 * - Kept in English: canvas (masculine, invariable: "i canvas"; "tela" was the
 *   other candidate, but the files are `.canvas` and a "tela" reads as a
 *   painting), card (feminine: "scheda" is already the tab), vault (masculine,
 *   as in `firemd vault`), team, Markdown, technical jargon (DOM, heap, PITR,
 *   Yjs, CRDT, uid) and the brand names.
 * - Labels of the desktop app are quoted in English, because that app does not
 *   ship in Italian: "Sign in with my account" is what the person sees there.
 *
 * Voice and typography:
 * - "tu" everywhere; buttons and menu items are imperatives ("Elimina").
 * - Quotes are “ ” and the apostrophe is ’, with no space after an elision ("l’app").
 * - A non-breaking space (U+00A0, typed literally) goes between a number and its unit.
 * - Never an article or a fused preposition right before `{date}`: it elides
 *   before 8 and 11 ("l’8 dicembre", "all’11"), so "il {date}" is wrong two days
 *   a month. Write "in data {date}" or put a colon before it.
 * - A count outside `plural()` is written so nothing has to agree with it
 *   ("Note importate: {count}").
 */
import type { Messages } from './index.ts'

export const it: Messages = {
  app: {
    loading: 'Caricamento…',
    untitled: 'Senza titolo',
    untitledFile: 'senza-titolo',
    folderFile: 'cartella',
    someone: 'Qualcuno',
    anonymous: 'Anonimo',
    unnamedPerson: 'Senza nome',
    editorPlaceholder: 'Inizia a scrivere…',
    folderName: 'Cartella',
    noAccess: 'Questa nota non esiste o non hai accesso.',
    loadingEditor: 'Caricamento dell’editor…',
  },
  units: {
    bytes: '{value} B',
    kilobytes: '{value} KB',
    megabytes: '{value} MB',
  },
  note: {
    tagOne: '{count} etichetta',
    tagMany: '{count} di etichette',
    propertyOne: '{count} proprietà',
    propertyMany: '{count} di proprietà',
    propertyOther: '{count} proprietà',
    renamedTag: 'Etichetta rinominata in {count} nota.',
    renamedTagMany: 'Etichetta rinominata in {count} di note.',
    renamedTagOther: 'Etichetta rinominata in {count} note.',
    renameTag: 'rinomina…',
    tagOther: '{count} etichette',
    deleteTitle: 'Eliminare “{title}”?',
    deleteBody: 'La nota sparisce per tutte le persone con cui era condivisa.',
    untitled: 'Senza titolo',
    kind: 'Nota',
    canvas: 'Canvas',
    titlePlaceholder: 'Senza titolo',
    titleLabel: 'Titolo della nota',
    bodyLabel: 'Testo della nota',
    marginLabel: 'Scheda del documento: versione {version}, ultima modifica: {date}',
  },
  pane: {
    label: 'Riquadro della nota',
    emptyTitle: 'Ancora nessuna nota',
    emptyPaneTitle: 'Riquadro vuoto',
    emptyHint:
      'Crea una nuova nota, oppure importa un vault di Obsidian (.zip o .md) e riprendi da dove eri.',
    emptyPaneHint:
      'Scegli una nota a sinistra e si apre qui. Dalla barra delle schede puoi dividere questo riquadro a destra o in basso.',
    createNote: 'Crea nota',
    importVault: 'Importa vault',
    creating: 'Creazione della nota…',
    loading: 'Caricamento…',
    resize: 'Ridimensiona i riquadri',
  },
  folder: {
    kind: 'Cartella',
    unnamed: 'Cartella',
    tagsTitle: 'Etichette della cartella',
    tagsLabel: 'Separale con una virgola o uno spazio (es. lavoro, clienti/acme)',
    renameTitle: 'Rinomina cartella',
    nameLabel: 'Nome',
  },
  notice: {
    dismiss: 'Chiudi',
    bell: 'Avviso: {text}',
    splitLimit: 'Hai raggiunto il limite di riquadri ({max})',
    exportDone: 'Note esportate: {count} in {file}, pronto da aprire in Obsidian.',
    exportDoneMissing:
      'Note esportate: {count} in {file}. Allegati mancanti nel file: {missing}. Quei link puntano ancora al cloud; esporta di nuovo per riprovare.',
    exportFailed: 'Impossibile esportare il vault. Controlla la connessione.',
    exportPreparing: 'Note da preparare: {count}…',
    exportProgress: 'Preparazione… {done}/{total}',
    orderNeedsManual: 'Imposta l’ordine della cartella su “Manuale” per spostare le note.',
    orderNeedsManualFolder: 'Imposta l’ordine dell’elenco su “Manuale” per spostare le cartelle.',
    orderSaveFailed: 'Impossibile salvare l’ordine. Controlla la connessione.',
    noteCreateFailed: 'Impossibile creare la nota. Controlla la connessione.',
    folderCreateFailed: 'Impossibile creare la cartella. Controlla la connessione.',
    folderDeleteFailed: 'Impossibile eliminare la cartella. Controlla la connessione.',
    noteDeleteFailed: 'Impossibile eliminare la nota. Controlla la connessione.',
    noteRenameForbidden: 'Non hai il permesso di rinominare questa nota.',
    noteRenameFailed: 'Impossibile rinominare la nota. Controlla la connessione.',
    moveFailed: 'Spostamento non riuscito. Controlla la connessione.',
    moveInvalid:
      'Una cartella non può essere spostata dentro sé stessa né superare {max} livelli di profondità.',
    importProgress: 'Importazione delle note: {done} di {total}',
    importDone: 'Note importate: {count}.',
    importDoneSkipped: 'Note importate: {count}. Elementi ignorati: {details}.',
    importSkippedSystem: 'file di sistema macOS ({count})',
    importSkippedAttachments: 'allegati ({count}; oltre 10\u00a0MB, non supportati o non collegati a una nota)',
    importFailedAttachments: 'allegati non caricati o non collegati ({count})',
    importSkippedLarge: 'note oltre 250 KB ({count})',
    importSkippedFailed: 'note non salvate ({count})',
    migrateStart: 'Testi da migrare: {count}…',
    migrateDone: 'Testi migrati: {count}.',
    migrateDoneFailed:
      'Testi migrati: {count}. Non riusciti: {failed}. Verifica che le regole siano pubblicate.',
    migrateFailed: 'Impossibile migrare i testi.',
    topUpDone: 'Credito aggiunto. Le modifiche in attesa si stanno sincronizzando.',
    subscribed: 'Piano attivo. Ora puoi scrivere senza limiti.',
  },
  quotaBand: {
    label: 'Sincronizzazione sospesa dal tuo piano',
    freeExhausted:
      'Hai raggiunto le {quota} modifiche gratuite di oggi. La quota si rinnova alle {utc} (ore {local} locali), oppure aggiungi subito 1 USD di credito. Il testo è salvato su questo dispositivo e si sincronizza appena possibile.',
    payExhausted:
      'Il tuo saldo è di 0 USD. Non è stato eliminato nulla: il testo è salvato su questo dispositivo e si sincronizza appena aggiungi credito.',
    storageOver:
      'Hai raggiunto il limite di spazio di {limit}. “{note}” è la nota più pesante ({size}). Esporta le note per liberare spazio; non è stato eliminato nulla.',
    storageOverNoNote:
      'Hai raggiunto il limite di spazio di {limit}. Esporta le note per liberare spazio; non è stato eliminato nulla.',
    emailUnverified:
      'Verifica la tua email per usare le modifiche gratuite giornaliere, oppure aggiungi credito. Il testo è salvato su questo dispositivo e si sincronizza subito dopo.',
    checkVerified: 'L’ho verificata',
    openUsage: 'Utilizzo e ricarica',
    topUp: 'Aggiungi credito',
    export: 'Esporta vault',
  },
  auth: {
    title: 'Le tue note Markdown, in cartelle, condivise.',
    subtitleBefore: 'Modifica in tempo reale sul tuo vault di Obsidian. Quello che scrivi resta un ',
    subtitleAfter: '.',
    signIn: 'Accedi con Google',
    embeddedTitle: 'Google rifiuterà questo browser.',
    embeddedOpenIn: 'Apri questo indirizzo in Chrome o Safari:',
  },
  sidebar: {
    label: 'Note e cartelle',
    newNote: 'Nuova nota',
    newFolder: 'Nuova cartella',
    newCanvas: 'Nuovo canvas',
    closePanel: 'Chiudi pannello',
    hidePanel: 'Nascondi pannello',
    showPanel: 'Mostra pannello',
    search: 'Cerca nelle note…',
    searchHint: 'Cerca note, canvas, cartelle ed etichette (Cmd/Ctrl+K)',
    account: 'Account e impostazioni',
    accountOf: '{name} · Account e impostazioni',
    noteActions: 'Azioni per {title}',
    folderActions: 'Azioni per {name}',
    tags: 'Etichette',
    filterByTag: 'Filtra per etichetta',
    showTags: 'Mostra etichette',
    hideTags: 'Nascondi etichette',
    clearTagFilter: 'Rimuovi il filtro per etichetta',
    clearTagFilterShort: 'Rimuovi filtro',
    syncStatus: 'Stato della sincronizzazione: {status}',
    empty: 'Vuota',
    noNotes: 'Ancora nessuna nota.',
    loading: 'Caricamento…',
    expandFolder: 'Mostra contenuto',
    collapseFolder: 'Nascondi contenuto',
    dropTarget: 'I nuovi elementi vengono creati qui',
    dropRoot: 'Sposta in Nessuna cartella',
    resize: 'Larghezza del pannello',
    resizeHint: 'Trascina per ridimensionare (doppio clic per ripristinare)',
  },
  rail: {
    openNotes: 'Pannello delle note',
    account: 'Account e impostazioni',
  },
  tabs: {
    listLabel: 'File aperti',
    closeShort: 'Chiudi',
    newNote: 'Nuova nota',
    splitRight: 'Dividi a destra',
    splitDown: 'Dividi in basso',
    closePane: 'Chiudi riquadro',
    renameOf: 'Rinomina {title}',
  },
  mobileBar: {
    label: 'Barra dei documenti',
    previous: 'Nota precedente',
    next: 'Nota successiva',
    newNote: 'Nuova nota',
    openOne: '{count} nota aperta',
    openMany: '{count} di note aperte',
    openOther: '{count} note aperte',
    search: 'Cerca nelle note',
    menu: 'Azioni della nota',
    switcher: 'Note aperte',
    close: 'Chiudi {title}',
    searchPlaceholder: 'Cerca nelle note…',
    results: 'Risultati',
    noResults: 'Nessuna nota corrisponde a “{query}”.',
    resultCount: '{count} risultato',
    resultCountMany: '{count} di risultati',
    resultCountOther: '{count} risultati',
    inNote: 'Nella nota',
    clear: 'Cancella ricerca',
  },
  quickSwitch: {
    title: 'Passaggio rapido',
    label: 'Cerca note, canvas, cartelle ed etichette',
    placeholder: 'Cerca note, canvas, cartelle, etichette…',
    results: 'Corrispondenze',
    prompt: 'Scrivi per cercare note, canvas, cartelle ed etichette.',
    noResults: 'Nessuna corrispondenza per “{query}”.',
    canvas: '{title} (Canvas)',
    keys: '↑↓ scorre · ↵ apre · Cmd/Ctrl+↵ apre in una nuova scheda · Esc chiude',
    bodyScope: 'Testo completo: {loaded} note su {total}, solo quelle aperte qui.',
    bodyAll: 'Testo completo di tutte le note ({total}).',
  },
  paneBar: {
    openNotes: 'Note aperte',
    tagFilterActive: 'Filtro per etichetta attivo',
    clearTagFilter: 'Rimuovi il filtro per etichetta',
    editingNow: 'Sta modificando ora',
  },
  desktop: {
    invalidLink: 'Questo link non funziona',
    invalidLinkBody:
      'Apri l’app desktop e premi “Sign in with my account”: il link viene generato lì, ' +
      'con la porta e il codice di questa connessione.',
    missingToken: 'Impossibile leggere il token della sessione. Esci e accedi di nuovo.',
    rejected: 'L’app desktop ha rifiutato la connessione ({status}).',
    connected: 'Fatto, account collegato',
    connectedBody:
      'Torna a FireMD Sync: ora si sincronizza con il tuo account. Puoi chiudere questa scheda.',
    connectTitle: 'Collega FireMD Sync',
    connect: 'Collega l’app',
    connectBody:
      'Stai collegando l’app desktop con {email}. L’app conserva la tua sessione; ' +
      'sul sito non cambia nulla.',
    signIn: 'Accedi con Google',
    signInBody:
      'Accedi con lo stesso account che usi sul sito. Poi torna all’app e la troverai collegata.',
    loading: 'Caricamento…',
    busy: 'Connessione…',
    retryHint:
      'Se dice che non riesce a connettersi, l’app si è chiusa o il tempo è scaduto: torna all’app ' +
      'e premi di nuovo “Sign in with my account”.',
  },
  access: {
    restricted: 'Privato',
    linkView: 'Chiunque abbia il link può leggere',
    linkEdit: 'Chiunque abbia il link può modificare',
  },
  role: {
    owner: 'Proprietario',
    editor: 'Modifica',
    viewer: 'Lettura',
  },
  sync: {
    local: 'Locale',
    localDetail: 'Salvato in questo browser. Accedi per conservarlo nel tuo account.',
    error: 'Errore di sincronizzazione',
    offline: 'Offline',
    saving: 'Salvataggio',
    connecting: 'Connessione',
    synced: 'Sincronizzato',
    offlineDetail: 'Le modifiche sono salvate qui e si sincronizzano quando torni online.',
    offlineDetailAtRisk:
      'Le modifiche sono in attesa in questo browser e si sincronizzano quando torni online. Questo browser non ha garantito di conservarle se lo spazio scarseggia: esporta la nota per tenerne una copia.',
    unsentOne: '{count} modifica non ancora inviata',
    unsentMany: '{count} di modifiche non ancora inviate',
    unsentOther: '{count} modifiche non ancora inviate',
    paused: 'Sincronizzazione sospesa',
    pausedDetail:
      'Le modifiche sono in attesa qui. Aggiungi credito o aspetta il rinnovo e si sincronizzano da sole.',
  },
  theme: {
    obsidiana: { name: 'Viola' },
    nordico: { name: 'Nordico' },
    niebla: { name: 'Nebbia' },
    lino: { name: 'Lino' },
    salvia: { name: 'Salvia' },
    miel: { name: 'Miele' },
    consola: { name: 'Terminale' },
    pizarra: { name: 'Ardesia' },
    tinta: { name: 'Inchiostro' },
    bruma: { name: 'Foschia' },
    oliva: { name: 'Oliva' },
    tabaco: { name: 'Tabacco' },
  },
  sort: {
    manual: 'Manuale',
    name: 'Nome (A-Z)',
    created: 'Data di creazione',
    updated: 'Data di modifica',
  },
  signIn: {
    blockedReferer:
      'Questa origine non è autorizzata nella chiave API di Firebase. Aggiungi questa porta ai referrer della chiave (vedi README).',
    popupBlocked: 'Il browser ha bloccato la finestra di Google. Consenti i popup per questo sito.',
    cancelled: 'La finestra di Google è stata chiusa prima di finire.',
    unsupported: 'Questo browser non consente l’accesso con Google.',
    automated: 'Questo sembra un browser automatizzato. Google blocca l’accesso da lì.',
    webview:
      'Sei nel browser integrato di un’altra app. Google blocca l’accesso da queste finestre.',
    electron:
      'Sei nella webview di un’app desktop (Electron). Google blocca l’accesso da lì.',
  },
  error: {
    firebaseNotConfigured: 'Firebase non è configurato',
    folderInheritedAcl:
      'Questa nota eredita i permessi della cartella. Cambia l’accesso dalla cartella.',
    emptyAgentName: 'Il nome non può essere vuoto',
    unnamedAgent: 'Senza nome',
    firestoreUnavailable: 'Firestore non è disponibile.',
    folderNotEmpty:
      'Questa cartella contiene ancora note scritte da altri account, e non è stato possibile spostarle fuori. Non è stato eliminato nulla.',
    topUpMinimum: 'La ricarica minima è di {amount} USD.',
    zipUnsupported: 'questo browser non può decomprimere i file ZIP',
    zipInvalid: 'il file non è uno ZIP valido',
    zipTooManyFiles: 'lo ZIP contiene troppi file ({count})',
    zipTooLarge: 'lo ZIP è troppo grande',
    updateTooLarge: 'L’ultima modifica è troppo grande per essere sincronizzata ({kb} KB)',
    corruptBlockFromPeer: 'Una modifica danneggiata da un altro dispositivo è stata scartata',
    blockHashMismatch: 'Una modifica che non corrisponde alla sua firma è stata scartata',
    signInFailed: 'Impossibile accedere con Google.',
    attachmentTooLarge: '“{name}” supera il limite di 10\u00a0MB per allegato.',
    attachmentUploadFailed: 'Impossibile caricare “{name}”. Controlla la connessione e riprova.',
    noPermissionEdit: 'Non hai il permesso di modificare questa nota',
    quotaExhausted:
      'Hai raggiunto il limite gratuito di oggi. Si rinnova alle 00:00 UTC, oppure puoi aggiungere 1 USD di credito. Il testo resta salvato su questo dispositivo.',
    balanceExhausted:
      'Saldo esaurito. Aggiungi credito per continuare a sincronizzare questa nota; il testo resta salvato su questo dispositivo.',
    emailUnverified:
      'Verifica la tua email per usare le modifiche gratuite giornaliere, oppure aggiungi credito. Il testo resta salvato su questo dispositivo.',
    storageOver:
      'Hai raggiunto il limite di spazio di 100 MB. Esporta le note per liberare spazio; non è stato eliminato nulla.',
  },
  property: {
    text: 'Testo',
    number: 'Numero',
    date: 'Data',
    checkbox: 'Sì/No',
    list: 'Elenco',
    yes: 'sì',
    no: 'no',
    remove: 'Rimuovi {key}',
    namePlaceholder: 'nome',
    nameLabel: 'Nome della proprietà',
    typeLabel: 'Tipo della nuova proprietà',
    valuePlaceholder: 'valore',
    valueLabel: 'Valore della nuova proprietà',
    addLabel: 'Aggiungi proprietà',
    valueOf: 'Valore di {key}',
    typeOf: 'Tipo di {key}',
  },
  crash: {
    title: 'Qualcosa si è rotto',
    body: 'Il problema è stato segnalato. Ricarica la pagina: le note sono salvate sul server e ritroverai la tua sessione.',
    reload: 'Ricarica',
  },
  menu: {
    label: 'Menu',
    search: 'Cerca…',
    clearSearch: 'Cancella ricerca',
    noResults: 'Nessun risultato',
    note: {
      permissions: 'Permessi',
      share: 'Condividi',
      moveUp: 'Sposta su',
      moveDown: 'Sposta giù',
      move: 'Sposta',
      export: 'Esporta',
      delete: 'Elimina',
    },
    folder: {
      newNote: 'Nuova nota',
      newFolder: 'Nuova cartella',
      rename: 'Rinomina',
      tags: 'Etichette',
      sort: 'Ordina',
      moveUp: 'Sposta su',
      moveDown: 'Sposta giù',
      share: 'Condividi',
      delete: 'Elimina',
      deleteTitle: 'Eliminare la cartella “{name}”?',
      deleteBody: 'Le sue note tornano nell’elenco principale e diventano private.',
    },
  },
  settings: {
    heading: 'Impostazioni',
    sections: 'Sezioni delle impostazioni',
    back: 'Torna alle impostazioni',
    version: 'FireMD {version}',
    tabs: {
      account: 'Account',
      appearance: 'Aspetto',
      language: 'Lingua',
      order: 'Ordine',
      usage: 'Utilizzo',
      team: 'Team',
      agents: 'Agenti e sync',
      vault: 'Vault',
    },
    hints: {
      appearance: 'Tema e caratteri',
      language: 'La lingua dell’interfaccia',
      order: 'Come si ordina l’elenco principale',
      usage: 'Costi, saldo e diagnostica',
      team: 'Piano, posti e chi paga',
      agents: 'Gli agenti e le app desktop',
      vault: 'Esporta o importa le tue note',
    },
    account: {
      signedIn: 'Le tue note si sincronizzano con questo account su ogni dispositivo da cui accedi.',
      reveal: 'Fai clic per mostrare {field}',
      fields: {
        name: 'il nome',
        email: 'l’indirizzo email',
      },
      facts: {
        notes: 'Note',
        folders: 'Cartelle',
        free: 'Piano gratuito',
        plan: 'Piano mensile',
        admin: 'Admin',
        guest: 'Questo browser',
      },
      guest:
        'Non hai effettuato l’accesso. Le tue note sono in questo browser; accedi per conservarle nel tuo account.',
      signIn: 'Accedi',
      signOut: 'Esci',
    },
    order: {
      hint: 'Vale per l’elenco fuori dalle cartelle. Ogni cartella mantiene il proprio ordine.',
    },
    vault: {
      export: 'Esporta tutto',
      import: 'Importa note',
      hint: 'L’esportazione scarica uno .zip con le tue note e cartelle. L’importazione legge Markdown, .canvas e vault di Obsidian.',
    },
    language: {
      label: 'Lingua dell’interfaccia',
      hint: 'Salvata in questo browser. L’interfaccia, le date e i numeri cambiano subito; le tue note non vengono tradotte.',
    },
  },
  share: {
    copyFailed: 'Impossibile copiare il link',
    inheritsPermission: 'Questa nota eredita i permessi della cartella.',
    alreadyHasAccess: 'Questa persona ha già accesso.',
    heading: 'Condividi la {kind} “{name}”',
    folder: 'cartella',
    note: 'nota',
    close: 'Chiudi',
    restrictedHint: 'Solo le persone nell’elenco.',
    linkViewHint: 'Chiunque abbia il link può leggere, nessuno può scrivere.',
    linkEditHint: 'Chiunque abbia il link può modificare in tempo reale.',
    linkLabel: 'Link di condivisione',
    copy: 'Copia',
    copied: 'Copiato',
    members: 'Persone con accesso',
    you: 'tu',
    roleOf: 'Permesso di {name}',
    removeAccess: 'Rimuovi l’accesso di {name}',
    addByEmail: 'Aggiungi una persona via email',
    newPersonRole: 'Permesso della nuova persona',
    add: 'Aggiungi',
    rolesHelp:
      'Lettura: può aprire e vedere. Modifica: può cambiare il contenuto e, nelle note condivise, scrivere in tempo reale.',
    inheritedBox:
      'Questa nota eredita i permessi della cartella “{folder}”. Per cambiare chi può leggerla o modificarla, condividi la cartella.',
    shareFolder: 'Condividi la cartella',
    folderInherits:
      'Le note di questa cartella ereditano questi permessi. Condividi il link di una nota per far entrare qualcuno a modificarla.',
    noAccount:
      'Questa persona deve accedere con Google almeno una volta prima di poter essere aggiunta.',
    emailPlaceholder: 'nome@esempio.it',
  },
  team: {
    heading: 'Team',
    planName: 'Piano team',
    price: '12 USD al mese per un massimo di 5 persone',
    seats: 'Posti occupati: {used} di {max}',
    seatsFull: 'Tutti e 5 i posti sono occupati.',
    seatsFullHint: 'Revoca un posto per invitare un’altra persona.',
    owner: 'Proprietario',
    member: 'Membro',
    you: 'Tu',
    addLabel: 'Invita via email',
    addPlaceholder: 'nome@esempio.it',
    add: 'Invita',
    revoke: 'Revoca',
    revokeHint:
      'La revoca libera subito il posto. La persona mantiene l’accesso alle note condivise con lei individualmente.',
    activate: 'Attiva il piano team',
    activating: 'Apertura del pagamento…',
    active: 'Attivo',
    pastDue: 'Pagamento non riuscito',
    canceled: 'Annullato',
    notActive: 'Non attivo',
    renews: 'Rinnovo: {date}',
    create: 'Crea team',
    createHint:
      'Una sola persona paga per un massimo di 5. 12 USD al mese fissi, senza costi per persona.',
    memberOf: 'Fai parte di questo team. Il proprietario paga l’utilizzo di tutti.',
    noTeam: 'Ancora nessun team.',
    noAccount: 'Nessun account usa questa email.',
    alreadyMember: 'Questa persona ha già un posto.',
    checkoutUnavailable: 'Il pagamento non è configurato in questa build.',
    error: {
      teamMissing: 'Il team non esiste ancora.',
      invalidUid: 'Non è possibile invitare questo account.',
      alreadyMember: 'Questa persona ha già un posto.',
      seatLimit: 'Il piano include 5 posti. Revocane uno per invitare un’altra persona.',
      notMember: 'Questa persona non ha un posto.',
      ownerSeat: 'Il posto del proprietario non può essere revocato.',
      forbidden: 'Solo il proprietario può gestire i posti.',
    },
  },
  common: {
    close: 'Chiudi',
    cancel: 'Annulla',
    save: 'Salva',
    delete: 'Elimina',
    deleting: 'Eliminazione…',
    working: 'Un momento…',
    loading: 'Caricamento…',
  },
  account: {
    label: 'Account',
    guest: 'Ospite',
    guestSubtitle: 'Nessun account · dati in questo browser',
  },
  canvas: {
    attachmentMissing: 'allegato non salvato',
    noteMissing: 'nota non trovata',
    surfaceLabel: 'Canvas',
    toolbar: {
      delete: 'Elimina',
      alignLeft: 'Allinea a sinistra',
      alignRight: 'Allinea a destra',
      alignTop: 'Allinea in alto',
      alignBottom: 'Allinea in basso',
      zoomToSelection: 'Zoom sulla selezione',
      label: 'Testo',
      direction: 'Direzione',
      deleteEdge: 'Elimina collegamento',
      edgeLabel: 'Testo del collegamento',
    },
    colour: {
      red: 'Rosso',
      orange: 'Arancione',
      yellow: 'Giallo',
      green: 'Verde',
      cyan: 'Ciano',
      violet: 'Viola',
      other: 'Personalizzato',
    },
    menu: {
      colour: 'Colore',
      noColour: 'Nessuno',
      snap: 'Aggancia',
      readOnly: 'Sola lettura',
      fit: 'Adatta',
      settings: 'Impostazioni',
      canvas: 'Canvas',
      newCard: 'Card',
      newGroup: 'Gruppo',
      addNote: 'Nota',
      addNoteTitle: 'Aggiungi nota',
      searchNote: 'Cerca…',
      noNotes: 'Nessuna nota',
      noNotesHint: 'Prima crea una nota',
      edgeLabel: 'Testo',
      noDirection: 'Nessuna',
      oneWay: 'Unidirezionale',
      bothWays: 'Bidirezionale',
      removeEdge: 'Rimuovi',
      edgeTitle: 'Collegamento',
      edit: 'Modifica',
      renameGroup: 'Rinomina',
      openNote: 'Apri',
      openLink: 'Apri',
      duplicate: 'Duplica',
      delete: 'Elimina',
      group: 'Gruppo',
      card: 'Card',
    },
    zoomIn: 'Ingrandisci',
    zoomOut: 'Riduci',
    fitToScreen: 'Adatta allo schermo (Maiusc+1)',
    emptyTitle: 'Canvas vuoto',
    emptyHint: 'Fai doppio clic per creare una card, o trascina una nota dal pannello.',
    emptyCard: 'Card vuota',
    tooLarge: 'Il canvas ha superato il limite di {max} caratteri: le ultime modifiche non vengono salvate. Elimina le schede o accorcia il loro testo, ed esporta il file per non perderlo.',
    dragToConnect: 'Trascina per collegare',
    edit: 'Modifica',
    centre: 'Centra',
    centreVertical: 'Centra in verticale',
    newCard: 'Nuova card',
    addNote: 'Aggiungi nota',
    newGroup: 'Nuovo gruppo',
    settings: 'Impostazioni del canvas',
  },
  usage: {
    heading: 'Utilizzo dell’account',
    todayCharge: 'Addebito di oggi',
    badge: { admin: 'Admin', prepaid: 'Prepagato', subscribed: 'Piano' },
    quota: {
      admin: 'Quota (admin)',
      daily: 'Quota giornaliera',
      over: 'Oltre la quota',
      near: 'Vicino al limite',
      used: '{percent}% usato',
      left: '{percent}% rimanente',
    },
    meter: {
      direction: 'Cosa mostrano le barre',
      used: 'Usato',
      left: 'Rimanente',
    },
    scope: {
      storage: 'Le tue note e gli allegati',
      human: 'Blocchi e testi che salvi nell’editor',
      agent: 'Comandi CLI e chiamate degli strumenti MCP',
    },
    remaining: {
      label: 'azioni di scrittura rimaste oggi',
      noCap: 'Il tuo piano copre la tua scrittura, senza un limite giornaliero.',
      admin: 'Nessun limite di quota su questo account.',
      agents: '{left} operazioni degli agenti rimaste oggi',
    },
    renewal: {
      now: 'Rinnovo adesso',
      momentarily: 'Rinnovo a momenti',
      in: 'Rinnovo tra {duration}',
      at: '{utc} ({local} nel tuo fuso)',
    },
    duration: {
      hours: '{hours} h {minutes} min',
      hoursOnly: '{hours} h',
      minutes: '{minutes} min',
      seconds: '{seconds} s',
    },
    wall: {
      soft: 'Sei al {percent}% della quota di scrittura di oggi: ne restano {left}. Rinnovo: {utc} ({local} nel tuo fuso).',
      heaviest: 'Le note più pesanti:',
      balance: 'Il tuo saldo: {amount}',
    },
    cost: {
      title: 'Addebito di oggi: {amount}',
      none: 'Nessun addebito oggi: tutto l’utilizzo rientra nella quota.',
      margin: 'Include {amount} di margine dell’app.',
      writes: 'Scritture',
      reads: 'Letture',
      deletes: 'Eliminazioni',
      storage: 'Spazio',
      pitr: 'Ripristino point-in-time',
      backup: 'Backup',
      egress: 'Trasferimento',
    },
    storage: 'Spazio',
    operations: 'Operazioni',
    humanOps: 'La tua scrittura',
    agentOps: 'Agenti',
    unlimited: 'Senza limite',
    quotaAdminHint:
      'Account admin: nessun limite di quota e nessun addebito. Leggere i tuoi dati è sempre consentito.',
    quotaHint:
      'La quota si rinnova ogni giorno: {storage} di spazio, {human} azioni di scrittura e {agent} operazioni degli agenti.',
    rules: {
      reads: 'Leggere le tue note non costa mai, nemmeno a quota esaurita.',
      agents:
        'I tuoi agenti usano la stessa dotazione giornaliera: {agent} operazioni al giorno, e non toccano mai le tue {human} azioni di scrittura.',
      realtime:
        'La collaborazione in tempo reale è la modalità a pagamento: il piano gratuito modifica in modalità leggera, senza presenza.',
    },
    chargeTitle: 'Dettaglio dell’addebito di oggi',
    chargeServerHint:
      'Il server ha contato {used} operazioni su {quota} oggi; l’addebito qui sopra è quello che viene scalato dal saldo.',
    chargeHint:
      'Paghi l’utilizzo oltre la quota giornaliera. L’utilizzo entro la quota è gratuito.',
    group: { content: 'Contenuto', sync: 'Sincronizzazione', server: 'Server', origin: 'Oggi, per origine' },
    stat: {
      notes: 'Note',
      folders: 'Cartelle',
      storage: 'Spazio',
      writes: 'Scritture',
      reads: 'Letture',
      deletes: 'Eliminazioni',
      sent: 'Inviati',
      received: 'Ricevuti',
      countedOps: 'Operazioni contate',
      ownEdits: 'Modifiche proprie',
      agentRuns: 'Esecuzioni degli agenti',
    },
    tabs: {
      usage: 'Utilizzo',
      balance: 'Saldo',
      diagnostics: 'Diagnostica',
    },
    diagnostics: {
      title: 'Questa scheda',
      heap: 'Heap in uso',
      heapUnavailable: 'non disponibile in questo browser',
      heapOf: 'di {limit}',
      domNodes: 'Nodi DOM',
      openNotes: 'Note aperte (sessione Yjs)',
      pendingBodies: 'Testi non migrati',
      pendingNone: 'nessuno',
      pendingListed: '{count} · {size} nell’elenco',
      cache: 'Cache del browser',
      cacheUnavailable: 'non disponibile',
      persistence: 'Bozza locale',
      persistenceGranted: 'conservata da questo browser',
      persistenceDefault: 'eliminabile (non ancora richiesto)',
      persistenceDenied: 'eliminabile (il browser ha rifiutato)',
      migrate: 'Migra i testi ora',
      refresh: 'Aggiorna',
    },
    balance: {
      title: 'Saldo prepagato',
      notLoaded: 'Non caricato',
      notLoadedHint:
        'Il saldo arriva con i dati dell’account. Se resta vuoto, controlla la connessione ' +
        'e riapri questa finestra.',
      available: 'Saldo disponibile',
      lowWarning:
        'Il tuo saldo è inferiore a {amount}. Ricarica per continuare a sincronizzare quando finisce la quota giornaliera gratuita; il testo resta salvato su questo dispositivo.',
      model: 'Modello',
      modelAdmin: 'Admin (nessun addebito)',
      modelPrepaid: 'Utilizzo giornaliero prepagato',
      modelSubscribed: 'Piano mensile',
      today: 'Addebito di oggi',
    },
    plan: {
      title: 'Piano mensile',
      price: '{price} al mese',
      none: '5 USD al mese coprono la tua scrittura, la collaborazione in tempo reale e la sincronizzazione desktop, senza limite giornaliero e senza ricariche. Gli agenti restano prepagati, con addebito per operazione.',
      subscribe: 'Abbonati per {price} al mese',
      manage: 'Gestisci piano',
      activeUntil: 'Fine del periodo: {date}',
      renews:
        'Si rinnova ogni mese. Puoi annullare quando vuoi; il piano resta attivo fino alla fine del periodo.',
      grace:
        'L’ultimo pagamento non è riuscito. Il piano scade in data {date}: aggiorna la carta per mantenerlo.',
      cancelled:
        'Annullato. Il piano scade in data {date}, poi torni alla quota giornaliera gratuita.',
      expired: 'Il piano è terminato in data {date}. Sei di nuovo nella quota giornaliera gratuita.',
      expiry:
        'Quando il piano finisce non viene eliminato nulla: lettura ed esportazione restano, e la scrittura torna alla quota giornaliera gratuita ({storage}, {human} azioni di scrittura al giorno).',
      unavailable:
        'Gli abbonamenti apriranno quando i pagamenti con carta saranno attivi in questa build.',
      state: {
        active: 'Attivo',
        grace: 'Pagamento non riuscito',
        cancelled: 'Annullato',
        expired: 'Terminato',
      },
    },
    topUp: {
      pack: 'Ricarica {amount}',
      other: 'Altro importo',
      submit: 'Ricarica',
      hint: 'Il saldo scade dopo 24 mesi. L’addebito viene scalato dal saldo ogni giorno e copre solo l’utilizzo oltre la quota giornaliera; gli account admin non pagano. Puoi caricare qualsiasi importo tra {min} e {max}: il saldo viene accreditato quando il pagamento è confermato.',
      range: 'L’importo deve essere compreso tra {min} e {max}.',
      requested: 'Richiesta di {amount} inviata. Viene accreditata quando il pagamento è confermato.',
    },
    footer:
      'Calcolato con le tariffe pubbliche di Firestore Standard (Stati Uniti): {reads} ogni 100.000 letture, {writes} ogni 100.000 scritture e {deletes} ogni 100.000 eliminazioni. L’addebito è giornaliero: l’utilizzo oltre la quota giornaliera, margine dell’app incluso. Lo spazio include PITR e backup, in proporzione ai byte archiviati. Le misurazioni le fa l’app: servono alla trasparenza, ma la fatturazione reale dovrà essere misurata dal server. I pagamenti con carta non sono ancora attivi: le richieste di ricarica restano in sospeso.',
  },
  renameTag: {
    heading: 'Rinomina etichetta',
    from: 'Etichetta attuale',
    to: 'Nuova etichetta (se esiste già, vengono unite)',
    hint: 'Le note che puoi modificare vengono riscritte. Quelle in cui non puoi scrivere restano come sono.',
    submit: 'Rinomina',
  },
  agents: {
    heading: 'Agenti collegati',
    intro:
      'Ogni sessione CLI che accede con il tuo account compare qui. Rinominala dall’app o con `firemd name`; l’id non cambia mai. La guida per gli agenti è su',
    giveTitle: 'Da dare al tuo agente',
    giveHelp:
      'Copia il prompt e incollalo nel tuo agente. Legge la guida e ti chiede solo quello che non può ottenere da solo.',
    copyPrompt: 'Copia prompt',
    copied: 'Copiato',
    copyFailed: 'Impossibile copiare. Seleziona il testo e copialo a mano.',
    syncTitle: 'App desktop',
    syncApp:
      'Vuoi le note sincronizzate con una cartella locale, sul computer o sul telefono, senza agenti?',
    syncAppLink: 'Scarica le app desktop.',
    listError:
      'Impossibile caricare l’elenco: {message}. Se hai appena aggiornato l’app, le nuove regole non sono ancora pubblicate.',
    empty: 'Ancora nessun agente. Installa la CLI ed esegui `firemd login`: si registra da solo.',
    never: 'mai usato',
    justNow: 'proprio ora',
    minutesAgo: '{count} min fa',
    hoursAgo: '{count} h fa',
    yesterday: 'ieri',
    daysAgo: '{count} giorni fa',
    nameOf: 'Nome di {name}',
    saveName: 'Salva nome',
    renameOf: 'Rinomina {name}',
    anonTitle: 'Collega un agente anonimo (facoltativo)',
    anonHelp:
      '`firemd login --agent` crea un account separato invece di usare il tuo. Quell’account vede solo la cartella che gli assegni, e puoi togliergliela da Condividi.',
    uidLabel: 'Uid dell’agente (da `firemd whoami`)',
    uidPlaceholder: 'es. Xk2mQ9vT4bLpR7sN1cZ8hJ3dF5gA',
    uidInvalid: 'L’uid ha 28 caratteri. Copialo da `firemd whoami`.',
    pickFolder: 'Scegli una cartella',
    folder: 'Cartella',
    role: 'Permesso dell’agente',
    createFolderFirst: '(prima crea una cartella)',
    linked: 'Fatto: ora l’agente può {action} “{folder}”.',
    actionEdit: 'modificare',
    actionRead: 'leggere',
    link: 'Collega',
  },
  sortDialog: {
    heading: 'Ordina “{name}”',
    inheritHint:
      'Le cartelle create dentro questa ne ereditano l’ordine, a meno che tu non ne imposti uno proprio.',
    manualHint: 'Usa Su e Giù per spostare cartelle e note.',
    updatedHint: 'Prima le più recenti.',
    createdHint: 'Prima le più vecchie.',
    nameHint: 'Dalla A alla Z.',
  },
  move: {
    heading: 'Sposta “{name}”',
    hint: 'Una volta spostata, la nota usa i permessi della cartella di destinazione.',
    noFolder: 'Nessuna cartella',
    noFolderHint: 'Solo tu',
    folder: 'Cartella',
    empty: 'Non hai ancora cartelle.',
  },
  themeDialog: {
    heading: 'Aspetto',
    presets: 'Temi pronti',
    presetsGroup: 'Temi',
    tabColors: 'Colori',
    tabTypeface: 'Carattere',
    typefaceNote: 'Testo delle note',
    typefaceUi: 'Interfaccia',
    typefaceSans: 'Sans',
    typefaceSerif: 'Serif',
    typefaceOldStyle: 'Antico',
    typefaceHybrid: 'Ibrido',
    typefaceMono: 'Mono',
    mix: 'Combina',
    mixHint: 'Prendi lo sfondo da un tema e il colore in risalto da un altro.',
    advanced: 'Avanzate',
    advancedHint:
      'Quello che non tocchi viene ricalcolato perché testo, bordi e avvisi restino leggibili. L’altro aspetto nasce dallo stesso disegno.',
    clearOverrides: 'Annulla i miei ritocchi ai colori',
    reset: 'Ripristina “{name}”',
    background: 'Sfondo',
    backgroundHint: 'Il colore di base delle barre e dell’elenco.',
    accent: 'Risalto',
    accentHint: 'Selezione, link e pulsanti.',
    tokenLabels: {
      bg: 'Sfondo generale',
      bg2: 'Pannelli',
      bg3: 'Barre laterali e campi',
      page: 'Foglio della nota',
      text: 'Testo',
      muted: 'Testo secondario',
      border: 'Bordi',
      accent: 'Risalto',
      accentInk: 'Risalto nel testo',
      accentSolid: 'Pulsanti pieni',
      danger: 'Errori',
      success: 'Conferme',
      warning: 'Avvisi',
    },
    tokenHints: {
      bg2: 'Elenco laterale, barre e riquadri.',
      bg3: 'Righe attive, campi e schede.',
      page: 'Il foglio su cui scrivi.',
      text: 'Titoli e paragrafi.',
      muted: 'Date, suggerimenti ed etichette attenuate.',
      border: 'Divisori e contorni.',
      accent: 'Selezione, focus e link.',
      accentInk: 'Il colore in risalto quando è testo.',
      accentSolid: 'Il colore in risalto come riempimento, con testo bianco.',
      danger: 'Eliminazione, errori e problemi di connessione.',
      success: 'Salvataggi e conferme.',
      warning: 'Avvisi e limiti.',
    },
    families: {
      surfaces: 'Superfici',
      text: 'Testo',
      borders: 'Bordi',
      accent: 'Risalto',
      states: 'Stati',
    },
    resetToken: 'Ripristina il colore originale di “{label}”',
    resetTokenShort: 'Ripristina l’originale',
    suggested: 'Colori suggeriti per “{label}”',
  },
  editor: {
    connecting: 'Connessione…',
    readOnly: 'Sola lettura',
    toolbar: 'Formato',
    heading1: 'Titolo 1',
    heading2: 'Titolo 2',
    bold: 'Grassetto',
    italic: 'Corsivo',
    list: 'Elenco',
    quote: 'Citazione',
  },
  drop: {
    left: 'Dividi a sinistra',
    right: 'Dividi a destra',
    top: 'Dividi in alto',
    down: 'Dividi in basso',
    center: 'Sposta qui',
  },
  crumbs: {
    folderOf: 'Cartella della nota',
  },
  guest: {
    welcomeTitle: 'Ti diamo il benvenuto in FireMD',
    welcomeBody:
      'FireMD è un editor Markdown collaborativo in tempo reale: note che si comportano come ' +
      'file, non come un documento proprietario. Quello che scrivi qui resta in questo ' +
      'browser finché non accedi.\n\n' +
      '**Cosa fa**\n\n' +
      '- **Collaborazione**: due persone scrivono nello stesso paragrafo senza pestarsi i piedi (CRDT). Cursori e selezioni sono condivisi.\n' +
      '- **Cartelle e permessi**: Proprietario, Modifica, Lettura, per cartella e per nota. Revocare un accesso ha effetto immediato.\n' +
      '- **Agenti, alle tue condizioni**: `firemd ls`, `firemd cat`, `firemd patch --etag …` e un server MCP, con esattamente i permessi che concedi.\n' +
      '- **Portabile**: il tuo Markdown resta Markdown. Titoli, elenchi, tabelle, blocchi di codice, proprietà. Esporta il vault quando vuoi, dopo aver effettuato l’accesso (è gratis).\n\n' +
      '**A chi serve**\n\n' +
      'A chi scrive già in Markdown, ai piccoli team che condividono una cartella di note e a ' +
      'chi vuole far lavorare un agente sulle proprie note senza cedere il proprio ' +
      'account. È un’app web, e le note che hai già aperto continuano a funzionare ' +
      'offline.\n\n' +
      '**Quanto costa**\n\n' +
      'Il piano gratuito comprende 100 MB di spazio, 6000 azioni di scrittura e 700 operazioni ' +
      'degli agenti al giorno, senza carta. Oltre questi limiti paghi da un saldo prepagato, in pacchetti da ' +
      '5 o 20 dollari, a prezzi unitari pubblici. Nessun abbonamento obbligatorio; c’è anche ' +
      'un piano facoltativo a pagamento mensile.\n\n' +
      '**Dove leggere di più**\n\n' +
      '- Piani e tariffe unitarie: `/pricing`\n' +
      '- La guida per gli agenti, la CLI e il server MCP: `/agent.md`\n' +
      '- Termini, privacy e rimborsi: `/terms`, `/privacy`, `/refund`\n\n' +
      'Accedi dal menu dell’ingranaggio per conservare queste note nel tuo account e condividerle. ' +
      'Puoi eliminare questa nota quando vuoi; la quota gratuita resta comunque tua.',
    storeSaved: 'Salvataggio nel tuo account completato. Note: {notes}, cartelle: {folders}.',
    storeSaveFailed:
      'Impossibile salvare il tuo spazio di lavoro locale. È ancora in questo browser.',
    save: 'Salva nel mio account',
    signIn: 'Accedi con Google',
    dialogTitle: 'Salvare la bozza?',
    dialogBody:
      'Hai scritto questo testo prima di accedere. Salvalo nel tuo account per conservarlo e condividerlo.',
    dialogKeep: 'Salva nel mio account',
    dialogDiscard: 'Scarta',
    saved: 'Bozza salvata nel tuo account.',
    saveFailed: 'Impossibile salvare la bozza. Riprova.',
    localBadge: 'Locale',
  },
  firstVisit: {
    label: 'Informazioni su FireMD',
    name: 'FireMD: note Markdown collaborative',
    tagline: 'Cartelle, permessi e un agente che modifica nel rispetto di quei permessi.',
    tour: 'Che cos’è?',
    pricing: 'Prezzi',
    dismiss: 'Chiudi',
  },
  gate: {
    importTitle: 'Accedi per importare le tue note',
    exportTitle: 'Accedi per esportare le tue note',
    body: 'Importare ed esportare spostano un intero vault attraverso il server, quindi serve un account. Accedere con Google è gratis, richiede un clic e nessuna carta.',
    freeQuota:
      'La quota gratuita è generosa: {storage} di spazio, {human} azioni di scrittura e {agent} operazioni degli agenti al giorno, senza abbonamento.',
    notNow: 'Non ora',
  },
}
