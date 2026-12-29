/**
 * French catalogue (fr-FR). Loaded only when the chosen language is `fr`
 * (`import()` inside `LOADERS`), so it never enters the boot chunk.
 *
 * Review: reviewed by the author (claude-opus-5-6, issue #29), string by string
 * against `en.ts` and on the rendered surfaces. No native speaker has read it
 * yet; whoever does should replace this line with their name.
 *
 * Glossary, decided once and identical in menus, `aria-label` and `title`:
 * - note → note · folder → dossier · tag → étiquette · property → propriété
 * - agent → agent · seat → place · balance → solde · credit → crédit
 * - pane (a split of the workspace) → volet · side panel → panneau · tab → onglet
 * - top up → recharger · quota → quota · sync → synchronisation ("synchro" only
 *   in a settings tab, where the full word does not fit)
 * - Kept in English: canvas (invariable: "les canvas"), vault (masculine: "le
 *   vault", as in Obsidian file names and `firemd vault`), Markdown, heap-level
 *   jargon (DOM, PITR, Yjs, CRDT, uid) and the brand names.
 * - Labels of the desktop app are quoted in English, because that app ships in
 *   English only: "Sign in with my account" is what the person sees there.
 *
 * Voice and typography:
 * - "vous" everywhere; buttons and menu items are infinitives ("Supprimer").
 * - Quotes are « » and the apostrophe is ’.
 * - A non-breaking space (U+00A0, typed literally) goes before `:` `;` `?` `!`
 *   `»`, after `«`, and between a number and its unit. `tests/i18n-fr.test.ts`
 *   fails on an ordinary space there.
 * - A count outside `plural()` is written so nothing has to agree with it
 *   ("Notes importées : {count}"), because 0 and 1 are singular in French.
 */
import type { Messages } from './index.ts'

export const fr: Messages = {
  app: {
    loading: 'Chargement…',
    untitled: 'Sans titre',
    untitledFile: 'sans-titre',
    folderFile: 'dossier',
    someone: 'Quelqu’un',
    anonymous: 'Anonyme',
    unnamedPerson: 'Sans nom',
    editorPlaceholder: 'Commencez à écrire…',
    folderName: 'Dossier',
    noAccess: 'Cette note n’existe pas ou vous n’y avez pas accès.',
    loadingEditor: 'Chargement de l’éditeur…',
  },
  units: {
    bytes: '{value} o',
    kilobytes: '{value} Ko',
    megabytes: '{value} Mo',
  },
  note: {
    tagOne: '{count} étiquette',
    tagMany: '{count} d’étiquettes',
    propertyOne: '{count} propriété',
    propertyMany: '{count} de propriétés',
    propertyOther: '{count} propriétés',
    renamedTag: 'Étiquette renommée dans {count} note.',
    renamedTagMany: 'Étiquette renommée dans {count} de notes.',
    renamedTagOther: 'Étiquette renommée dans {count} notes.',
    renameTag: 'renommer…',
    tagOther: '{count} étiquettes',
    deleteTitle: 'Supprimer « {title} » ?',
    deleteBody: 'La note disparaît pour toutes les personnes avec qui elle était partagée.',
    deleteBodyTrash: 'La note est déplacée dans la Corbeille et peut être restaurée pendant 30 jours avant sa suppression définitive.',
    backlinkOne: '{count} lien entrant',
    backlinkOther: '{count} liens entrants',
    backlinksLabel: 'Liens entrants',
    backlinksLoading: 'Recherche des liens entrants…',
    backlinksEmpty: 'Aucune note ne pointe encore vers cette note.',
    backlinksFailed: 'Impossible de charger les liens entrants.',
    backlinksPartial: 'Certaines notes n’ont pas pu être vérifiées.',
    backlinksRetry: 'Réessayer',
    untitled: 'Sans titre',
    kind: 'Note',
    canvas: 'Canvas',
    titlePlaceholder: 'Sans titre',
    titleLabel: 'Titre de la note',
    bodyLabel: 'Corps de la note',
    marginLabel: 'Fiche du document : version {version}, mise à jour le {date}',
    encryptedTitle: 'Note chiffrée',
    encryptedUnavailable: 'Mettez à jour pour ouvrir cette note.',
  },
  pane: {
    label: 'Volet de notes',
    emptyTitle: 'Aucune note pour le moment',
    emptyPaneTitle: 'Volet vide',
    emptyHint:
      'Créez une note, ou importez un vault Obsidian (.zip ou .md) et reprenez là où vous en étiez.',
    emptyPaneHint:
      'Choisissez une note à gauche et elle s’ouvre ici. Depuis la barre d’onglets, vous pouvez diviser ce volet à droite ou en bas.',
    createNote: 'Créer une note',
    importVault: 'Importer un vault',
    creating: 'Création de la note…',
    loading: 'Chargement…',
    resize: 'Redimensionner les volets',
  },
  folder: {
    kind: 'Dossier',
    unnamed: 'Dossier',
    tagsTitle: 'Étiquettes du dossier',
    tagsLabel: 'Séparez par une virgule ou une espace (ex. travail, clients/acme)',
    renameTitle: 'Renommer le dossier',
    nameLabel: 'Nom',
  },
  notice: {
    dismiss: 'Fermer',
    bell: 'Avis : {text}',
    splitLimit: 'Nombre maximal de volets atteint ({max})',
    exportDone: 'Notes exportées\u00a0: {count} dans {file}, prêt à ouvrir dans Obsidian.',
    exportDoneMissing:
      'Notes exportées\u00a0: {count} dans {file}. Pièces jointes absentes du fichier\u00a0: {missing}. Ces liens pointent toujours vers le cloud\u00a0; exportez à nouveau pour réessayer.',
    exportDoneSkippedEncrypted:
      'Notes exportées\u00a0: {count} dans {file}. Notes chiffrées verrouillées ignorées\u00a0: {skipped}.',
    exportFailed: 'Impossible d’exporter le vault. Vérifiez la connexion.',
    exportPreparing: 'Notes à préparer : {count}…',
    exportProgress: 'Préparation… {done}/{total}',
    orderNeedsManual: 'Réglez le tri du dossier sur « Manuel » pour déplacer des notes.',
    orderNeedsManualFolder: 'Réglez le tri de la liste sur « Manuel » pour déplacer des dossiers.',
    orderSaveFailed: 'Impossible d’enregistrer l’ordre. Vérifiez la connexion.',
    noteCreateFailed: 'Impossible de créer la note. Vérifiez la connexion.',
    folderCreateFailed: 'Impossible de créer le dossier. Vérifiez la connexion.',
    folderDeleteFailed: 'Impossible de supprimer le dossier. Vérifiez la connexion.',
    noteDeleteFailed: 'Impossible de supprimer la note. Vérifiez la connexion.',
    noteRenameForbidden: 'Vous n’avez pas l’autorisation de renommer cette note.',
    noteRenameFailed: 'Impossible de renommer la note. Vérifiez la connexion.',
    moveFailed: 'Déplacement impossible. Vérifiez la connexion.',
    moveEncrypted: 'Les notes chiffrées ne peuvent pas encore être déplacées vers un autre dossier.',
    moveInvalid:
      'Un dossier ne peut pas être déplacé dans lui-même ni dépasser {max} niveaux d’imbrication.',
    importProgress: 'Importation des notes : {done} sur {total}',
    importDone: 'Notes importées : {count}.',
    importDoneSkipped: 'Notes importées : {count}. Éléments ignorés : {details}.',
    importSkippedSystem: 'fichiers système macOS ({count})',
    importSkippedAttachments: 'pièces jointes de plus de 10\u00a0Mo, non prises en charge ou liées à aucune note ({count})',
    importFailedAttachments: 'pièces jointes non envoyées ou non liées ({count})',
    importSkippedLarge: 'notes de plus de 250 Ko ({count})',
    importSkippedFailed: 'échecs d’enregistrement ({count})',
    migrateStart: 'Migration des contenus ({count})…',
    migrateDone: 'Contenus migrés : {count}.',
    migrateDoneFailed:
      'Contenus migrés : {count}. Échecs : {failed}. Vérifiez que les règles sont déployées.',
    migrateFailed: 'Impossible de migrer les contenus.',
    topUpDone: 'Crédit ajouté. Vos modifications en attente se synchronisent.',
    subscribed: 'Forfait actif. L’écriture illimitée est activée.',
  },
  /** The plan wall above the page: what happened, when it lifts, what to do. */
  quotaBand: {
    label: 'Synchronisation suspendue par votre forfait',
    freeExhausted:
      'Vous avez atteint les {quota} modifications gratuites du jour. Le quota se renouvelle à {utc} ({local} chez vous), ou ajoutez 1 $US de crédit maintenant. Votre texte est enregistré sur cet appareil et se synchronise juste après.',
    payExhausted:
      'Votre solde est de 0 $US. Rien n’a été supprimé : votre texte est enregistré sur cet appareil et se synchronise dès que vous ajoutez du crédit.',
    storageOver:
      'Vous avez atteint la limite de stockage de {limit}. « {note} » est la note la plus lourde ({size}). Exportez vos notes pour libérer de l’espace ; rien n’a été supprimé.',
    storageOverNoNote:
      'Vous avez atteint la limite de stockage de {limit}. Exportez vos notes pour libérer de l’espace ; rien n’a été supprimé.',
    emailUnverified:
      'Vérifiez votre adresse e-mail pour utiliser les modifications gratuites du jour, ou ajoutez du crédit. Votre texte est enregistré sur cet appareil et se synchronise juste après.',
    checkVerified: 'C’est vérifié',
    openUsage: 'Utilisation et recharge',
    topUp: 'Ajouter du crédit',
    export: 'Exporter le vault',
  },
  auth: {
    title: 'Vos notes Markdown, dans des dossiers, partagées.',
    subtitleBefore:
      'Édition en temps réel sur votre vault Obsidian. Ce que vous écrivez reste un fichier ',
    subtitleAfter: '.',
    signIn: 'Se connecter avec Google',
    embeddedTitle: 'Google va refuser ce navigateur.',
    embeddedOpenIn: 'Ouvrez cette adresse dans Chrome ou Safari :',
  },
  sidebar: {
    label: 'Notes et dossiers',
    newNote: 'Nouvelle note',
    newFolder: 'Nouveau dossier',
    newEncryptedFolder: 'Nouveau dossier chiffré',
    newCanvas: 'Nouveau canvas',
    closePanel: 'Fermer le panneau',
    hidePanel: 'Masquer le panneau',
    showPanel: 'Afficher le panneau',
    search: 'Rechercher des notes…',
    searchHint: 'Rechercher des notes, canvas, dossiers et étiquettes (Cmd/Ctrl+K)',
    account: 'Compte et réglages',
    accountOf: '{name} · Compte et réglages',
    noteActions: 'Actions pour {title}',
    folderActions: 'Actions pour {name}',
    tags: 'Étiquettes',
    filterByTag: 'Filtrer par étiquette',
    showTags: 'Afficher les étiquettes',
    hideTags: 'Masquer les étiquettes',
    clearTagFilter: 'Effacer le filtre d’étiquettes',
    clearTagFilterShort: 'Effacer le filtre',
    syncStatus: 'État de la synchronisation : {status}',
    empty: 'Vide',
    noNotes: 'Aucune note pour le moment.',
    loading: 'Chargement…',
    expandFolder: 'Afficher le contenu',
    collapseFolder: 'Masquer le contenu',
    dropTarget: 'Les nouveaux éléments sont créés ici',
    dropRoot: 'Déplacer vers Aucun dossier',
    resize: 'Largeur du panneau',
    resizeHint: 'Glissez pour redimensionner (double-clic pour réinitialiser)',
  },
  rail: {
    openNotes: 'Panneau des notes',
    account: 'Compte et réglages',
  },
  tabs: {
    listLabel: 'Fichiers ouverts',
    closeShort: 'Fermer',
    newNote: 'Nouvelle note',
    splitRight: 'Diviser à droite',
    splitDown: 'Diviser en bas',
    closePane: 'Fermer le volet',
    renameOf: 'Renommer {title}',
  },
  /** The phone's floating bar: see `en.ts`. */
  mobileBar: {
    label: 'Barre de documents',
    previous: 'Note précédente',
    next: 'Note suivante',
    newNote: 'Nouvelle note',
    openOne: '{count} note ouverte',
    openMany: '{count} de notes ouvertes',
    openOther: '{count} notes ouvertes',
    search: 'Rechercher des notes',
    menu: 'Actions de la note',
    switcher: 'Notes ouvertes',
    close: 'Fermer {title}',
    searchPlaceholder: 'Rechercher des notes…',
    results: 'Résultats',
    noResults: 'Aucune note ne correspond à « {query} ».',
    resultCount: '{count} résultat',
    resultCountMany: '{count} de résultats',
    resultCountOther: '{count} résultats',
    inNote: 'Dans la note',
    clear: 'Effacer la recherche',
  },
  quickSwitch: {
    title: 'Navigation rapide',
    label: 'Rechercher des notes, canvas, dossiers et étiquettes',
    placeholder: 'Rechercher notes, canvas, dossiers, étiquettes…',
    results: 'Correspondances',
    prompt: 'Saisissez du texte pour rechercher des notes, canvas, dossiers et étiquettes.',
    noResults: 'Rien ne correspond à « {query} ».',
    canvas: '{title} (Canvas)',
    keys: '↑↓ parcourir · ↵ ouvrir · Cmd/Ctrl+↵ ouvrir dans un nouvel onglet · Échap fermer',
    bodyScope: 'Texte intégral : {loaded} notes sur {total}, uniquement celles ouvertes ici.',
    bodyAll: 'Texte intégral de toutes les notes ({total}).',
  },
  paneBar: {
    openNotes: 'Notes ouvertes',
    tagFilterActive: 'Filtre d’étiquettes actif',
    clearTagFilter: 'Effacer le filtre d’étiquettes',
    editingNow: 'En cours de modification',
  },
  desktop: {
    invalidLink: 'Ce lien ne fonctionne pas',
    invalidLinkBody:
      'Ouvrez l’app de bureau et choisissez « Sign in with my account » : le lien y est généré, ' +
      'avec le port et le code de cette connexion.',
    missingToken: 'Impossible de lire le jeton de session. Déconnectez-vous puis reconnectez-vous.',
    rejected: 'L’app de bureau a refusé la connexion ({status}).',
    connected: 'C’est fait, compte connecté',
    connectedBody:
      'Revenez à FireMD Sync : la synchronisation avec votre compte est en cours. Vous pouvez fermer cet onglet.',
    connectTitle: 'Connecter FireMD Sync',
    connect: 'Connecter l’app',
    connectBody:
      'Vous connectez l’app de bureau avec {email}. L’app conserve votre session ; ' +
      'rien ne change sur le site.',
    signIn: 'Se connecter avec Google',
    signInBody:
      'Connectez-vous avec le même compte que sur le site. Revenez ensuite à l’app : elle sera connectée.',
    loading: 'Chargement…',
    busy: 'Connexion…',
    retryHint:
      'Si la connexion échoue, l’app s’est fermée ou le délai est écoulé : revenez à l’app ' +
      'et choisissez à nouveau « Sign in with my account ».',
  },
  access: {
    restricted: 'Privé',
    linkView: 'Toute personne ayant le lien peut lire',
    linkEdit: 'Toute personne ayant le lien peut modifier',
  },
  role: {
    owner: 'Propriétaire',
    editor: 'Peut modifier',
    viewer: 'Lecture seule',
  },
  sync: {
    local: 'Local',
    localDetail: 'Enregistré dans ce navigateur. Connectez-vous pour le garder dans votre compte.',
    error: 'Erreur de synchronisation',
    offline: 'Hors ligne',
    saving: 'Enregistrement',
    connecting: 'Connexion',
    synced: 'Synchronisé',
    offlineDetail:
      'Vos modifications sont enregistrées ici et se synchronisent quand vous vous reconnectez.',
    // Shown while the browser has not promised to keep this origin's storage, so
    // it must not say "enregistrées".
    offlineDetailAtRisk:
      'Vos modifications attendent dans ce navigateur et se synchronisent quand vous vous reconnectez. Ce navigateur n’a pas garanti de les conserver si le stockage vient à manquer : exportez la note pour en garder une copie.',
    unsentOne: '{count} modification pas encore envoyée',
    unsentMany: '{count} de modifications pas encore envoyées',
    unsentOther: '{count} modifications pas encore envoyées',
    paused: 'Synchronisation suspendue',
    pausedDetail:
      'Vos modifications attendent ici. Ajoutez du crédit ou attendez le renouvellement, et elles se synchronisent toutes seules.',
  },
  theme: {
    obsidiana: { name: 'Violet' },
    nordico: { name: 'Nordique' },
    niebla: { name: 'Brume' },
    lino: { name: 'Lin' },
    salvia: { name: 'Sauge' },
    miel: { name: 'Miel' },
    consola: { name: 'Console' },
    pizarra: { name: 'Ardoise' },
    tinta: { name: 'Encre' },
    bruma: { name: 'Voile' },
    oliva: { name: 'Olive' },
    tabaco: { name: 'Tabac' },
  },
  sort: {
    manual: 'Manuel',
    name: 'Nom (A-Z)',
    created: 'Date de création',
    updated: 'Date de modification',
  },
  signIn: {
    blockedReferer:
      'Cette origine n’est pas autorisée sur la clé d’API Firebase. Ajoutez ce port aux référents de la clé (voir README).',
    popupBlocked:
      'Le navigateur a bloqué la fenêtre Google. Autorisez les fenêtres pop-up pour ce site.',
    cancelled: 'La fenêtre Google a été fermée avant la fin.',
    unsupported: 'Ce navigateur ne permet pas la connexion avec Google.',
    automated: 'Ce navigateur semble automatisé. Google y bloque la connexion.',
    webview:
      'Vous êtes dans le navigateur intégré d’une autre app. Google bloque la connexion dans ces vues.',
    electron:
      'Vous êtes dans la vue web d’une app de bureau (Electron). Google y bloque la connexion.',
  },
  error: {
    firebaseNotConfigured: 'Firebase n’est pas configuré',
    folderInheritedAcl:
      'Cette note hérite des autorisations de son dossier. Modifiez l’accès sur le dossier.',
    emptyAgentName: 'Le nom ne peut pas être vide',
    unnamedAgent: 'Sans nom',
    firestoreUnavailable: 'Firestore n’est pas disponible.',
    folderNotEmpty:
      'Ce dossier contient encore des notes écrites par d’autres comptes, et elles n’ont pas pu être déplacées. Rien n’a été supprimé.',
    topUpMinimum: 'La recharge minimale est de {amount} $US.',
    zipUnsupported: 'ce navigateur ne peut pas décompresser les fichiers ZIP',
    zipInvalid: 'le fichier n’est pas un ZIP valide',
    zipTooManyFiles: 'le ZIP contient trop de fichiers ({count})',
    zipTooLarge: 'le ZIP est trop volumineux',
    updateTooLarge: 'La dernière modification est trop volumineuse pour être synchronisée ({kb} Ko)',
    corruptBlockFromPeer: 'Une modification corrompue venant d’un autre appareil a été écartée',
    blockHashMismatch: 'Une modification qui ne correspond pas à sa signature a été écartée',
    signInFailed: 'Impossible de se connecter avec Google.',
    attachmentTooLarge: '«\u00a0{name}\u00a0» dépasse la limite de 10\u00a0Mo par pièce jointe.',
    attachmentUploadFailed: 'Impossible d’envoyer «\u00a0{name}\u00a0». Vérifiez la connexion et réessayez.',
    noPermissionEdit: 'Vous n’avez pas l’autorisation de modifier cette note',
    quotaExhausted:
      'Vous avez atteint la limite gratuite du jour. Elle se renouvelle à 00:00 UTC, ou vous pouvez ajouter 1 $US de crédit. Votre texte reste enregistré sur cet appareil.',
    balanceExhausted:
      'Votre solde est épuisé. Ajoutez du crédit pour continuer à synchroniser cette note ; votre texte reste enregistré sur cet appareil.',
    emailUnverified:
      'Vérifiez votre adresse e-mail pour utiliser les modifications gratuites du jour, ou ajoutez du crédit. Votre texte reste enregistré sur cet appareil.',
    storageOver:
      'Vous avez atteint la limite de stockage de 100 Mo. Exportez vos notes pour libérer de l’espace ; rien n’a été supprimé.',
  },
  property: {
    text: 'Texte',
    number: 'Nombre',
    date: 'Date',
    checkbox: 'Oui/Non',
    list: 'Liste',
    yes: 'oui',
    no: 'non',
    remove: 'Retirer {key}',
    namePlaceholder: 'nom',
    nameLabel: 'Nom de la propriété',
    typeLabel: 'Type de la nouvelle propriété',
    valuePlaceholder: 'valeur',
    valueLabel: 'Valeur de la nouvelle propriété',
    addLabel: 'Ajouter une propriété',
    valueOf: 'Valeur de {key}',
    typeOf: 'Type de {key}',
  },
  crash: {
    title: 'Une erreur est survenue',
    body: 'Elle a été signalée. Rechargez la page : vos notes sont enregistrées sur le serveur et vous retrouverez votre session.',
    reload: 'Recharger',
  },
  menu: {
    label: 'Menu',
    search: 'Rechercher…',
    clearSearch: 'Effacer la recherche',
    noResults: 'Aucun résultat',
    note: {
      permissions: 'Autorisations',
      share: 'Partager',
      moveUp: 'Monter',
      moveDown: 'Descendre',
      move: 'Déplacer',
      export: 'Exporter',
      delete: 'Supprimer',
    },
    folder: {
      newNote: 'Nouvelle note',
      newFolder: 'Nouveau dossier',
      newEncryptedFolder: 'Nouveau dossier chiffré',
      encrypt: 'Chiffrer le dossier…',
      resumeEncrypt: 'Reprendre le chiffrement…',
      decrypt: 'Déchiffrer le dossier…',
      rename: 'Renommer',
      tags: 'Étiquettes',
      sort: 'Tri',
      moveUp: 'Monter',
      moveDown: 'Descendre',
      share: 'Partager',
      delete: 'Supprimer',
      deleteTitle: 'Supprimer le dossier « {name} » ?',
      deleteBody: 'Ses notes reviennent à la liste racine et deviennent privées.',
    },
  },
  settings: {
    heading: 'Réglages',
    sections: 'Sections des réglages',
    back: 'Retour aux réglages',
    version: 'FireMD {version}',
    tabs: {
      account: 'Compte',
      appearance: 'Apparence',
      language: 'Langue',
      order: 'Tri',
      usage: 'Utilisation',
      team: 'Équipe',
      agents: 'Agents et synchro',
      vault: 'Vault',
    },
    hints: {
      appearance: 'Thème et polices',
      language: 'La langue de l’interface',
      order: 'Comment la liste racine est triée',
      usage: 'Coût, solde et diagnostic',
      team: 'Forfait, places et qui paie',
      agents: 'Agents et apps de bureau',
      vault: 'Exporter ou importer vos notes',
    },
    account: {
      signedIn:
        'Vos notes se synchronisent avec ce compte sur chaque appareil où vous vous connectez.',
      // The label says what the click does, never the value it hides.
      reveal: 'Cliquez pour afficher {field}',
      fields: {
        name: 'le nom',
        email: 'l’adresse e-mail',
      },
      facts: {
        notes: 'Notes',
        folders: 'Dossiers',
        free: 'Forfait gratuit',
        plan: 'Forfait mensuel',
        admin: 'Admin',
        guest: 'Ce navigateur',
      },
      guest:
        'Aucun compte connecté. Vos notes se trouvent dans ce navigateur ; connectez-vous pour les garder dans votre compte.',
      signIn: 'Se connecter',
      signOut: 'Se déconnecter',
    },
    order: {
      hint: 'S’applique à la liste hors de tout dossier. Chaque dossier garde son propre tri.',
    },
    vault: {
      export: 'Tout exporter',
      import: 'Importer des notes',
      hint: 'L’exportation télécharge un .zip de vos notes et dossiers. L’importation lit le Markdown, les .canvas et les vaults Obsidian.',
    },
    language: {
      label: 'Langue de l’interface',
      hint: 'Enregistrée dans ce navigateur. L’interface, les dates et les nombres changent aussitôt ; vos notes ne sont pas traduites.',
    },
  },
  share: {
    copyFailed: 'Impossible de copier le lien',
    inheritsPermission: 'Cette note hérite des autorisations de son dossier.',
    alreadyHasAccess: 'Cette personne a déjà accès.',
    noEncryptionKey: 'Cette personne n’a pas encore configuré le chiffrement.',
    memberKeyMissing:
      'Impossible de changer la clé du dossier\u00a0: {name} n’a pas publié de clé de chiffrement. Personne n’a été retiré.',
    keyChangedTitle: 'La clé publique de {name} a changé',
    keyChangedBody: 'Épinglée\u00a0: {oldKey} — Nouvelle\u00a0: {newKey}. Vérifiez avant d’accorder l’accès.',
    cancel: 'Annuler',
    trustAndGrant: 'Faire confiance et accorder',
    // `{kind}` carries its article, so the sentence agrees with either noun.
    heading: 'Partager {kind} « {name} »',
    folder: 'le dossier',
    note: 'la note',
    close: 'Fermer',
    restrictedHint: 'Uniquement les personnes de la liste.',
    linkViewHint: 'Toute personne ayant le lien peut lire, personne ne peut écrire.',
    linkEditHint: 'Toute personne ayant le lien peut modifier en temps réel.',
    linkLabel: 'Lien de partage',
    copy: 'Copier',
    copied: 'Copié',
    members: 'Personnes ayant accès',
    you: 'vous',
    roleOf: 'Autorisation de {name}',
    removeAccess: 'Retirer l’accès de {name}',
    addByEmail: 'Ajouter une personne par e-mail',
    newPersonRole: 'Autorisation de la nouvelle personne',
    add: 'Ajouter',
    rolesHelp:
      'Lecture seule : peut ouvrir et consulter. Peut modifier : peut changer le contenu et, dans les notes partagées, écrire en temps réel.',
    inheritedBox:
      'Cette note hérite des autorisations du dossier « {folder} ». Pour changer qui peut la lire ou la modifier, partagez le dossier.',
    shareFolder: 'Partager le dossier',
    folderInherits:
      'Les notes de ce dossier héritent de ces autorisations. Partagez le lien d’une note pour que quelqu’un puisse venir la modifier.',
    noAccount:
      'Cette personne doit s’être connectée avec Google au moins une fois avant de pouvoir être ajoutée.',
    emailPlaceholder: 'nom@exemple.fr',
  },
  team: {
    heading: 'Équipe',
    planName: 'Forfait Équipe',
    price: '12 $US/mois jusqu’à 5 personnes',
    seats: '{used}/{max} places',
    seatsFull: 'Les 5 places sont prises.',
    seatsFullHint: 'Retirez une place pour inviter quelqu’un d’autre.',
    owner: 'Propriétaire',
    member: 'Membre',
    you: 'Vous',
    addLabel: 'Inviter par e-mail',
    addPlaceholder: 'nom@exemple.fr',
    add: 'Inviter',
    revoke: 'Retirer',
    revokeHint:
      'Retirer une place la libère immédiatement. La personne garde l’accès aux notes partagées individuellement avec elle.',
    activate: 'Activer le forfait Équipe',
    activating: 'Ouverture du paiement…',
    active: 'Actif',
    pastDue: 'Échec du paiement',
    canceled: 'Résilié',
    notActive: 'Inactif',
    renews: 'Renouvellement le {date}',
    create: 'Créer une équipe',
    createHint:
      'Une seule personne paie pour 5 au maximum. 12 $US/mois au total, sans supplément par personne.',
    memberOf:
      'Vous êtes membre de cette équipe. Le ou la propriétaire paie l’utilisation de tout le monde.',
    noTeam: 'Aucune équipe pour le moment.',
    noAccount: 'Aucun compte n’utilise cette adresse e-mail.',
    alreadyMember: 'Cette personne a déjà une place.',
    checkoutUnavailable: 'Le paiement n’est pas configuré dans cette version.',
    error: {
      teamMissing: 'L’équipe n’existe pas encore.',
      invalidUid: 'Ce compte ne peut pas être invité.',
      alreadyMember: 'Cette personne a déjà une place.',
      seatLimit: 'Le forfait comprend 5 places. Retirez-en une pour inviter quelqu’un d’autre.',
      notMember: 'Cette personne n’a pas de place.',
      ownerSeat: 'La place du ou de la propriétaire ne peut pas être retirée.',
      forbidden: 'Seul le ou la propriétaire peut gérer les places.',
    },
  },
  common: {
    close: 'Fermer',
    cancel: 'Annuler',
    save: 'Enregistrer',
    delete: 'Supprimer',
    deleting: 'Suppression…',
    working: 'En cours…',
    loading: 'Chargement…',
  },
  account: {
    label: 'Compte',
    guest: 'Invité',
    guestSubtitle: 'Sans compte · données dans ce navigateur',
  },
  canvas: {
    attachmentMissing: 'pièce jointe non enregistrée',
    noteMissing: 'note introuvable',
    surfaceLabel: 'Canvas',
    toolbar: {
      delete: 'Supprimer',
      alignLeft: 'Aligner à gauche',
      alignRight: 'Aligner à droite',
      alignTop: 'Aligner en haut',
      alignBottom: 'Aligner en bas',
      zoomToSelection: 'Zoomer sur la sélection',
      label: 'Libellé',
      direction: 'Direction',
      deleteEdge: 'Supprimer la liaison',
      edgeLabel: 'Libellé de la liaison',
    },
    colour: {
      red: 'Rouge',
      orange: 'Orange',
      yellow: 'Jaune',
      green: 'Vert',
      cyan: 'Cyan',
      violet: 'Violet',
      other: 'Personnalisée',
    },
    menu: {
      colour: 'Couleur',
      noColour: 'Aucune',
      snap: 'Aimanter',
      readOnly: 'Lecture seule',
      fit: 'Ajuster',
      settings: 'Réglages',
      canvas: 'Canvas',
      newCard: 'Carte',
      newGroup: 'Groupe',
      addNote: 'Note',
      addNoteTitle: 'Ajouter une note',
      searchNote: 'Rechercher…',
      noNotes: 'Aucune note',
      noNotesHint: 'Créez d’abord une note',
      edgeLabel: 'Libellé',
      noDirection: 'Aucune',
      oneWay: 'Sens unique',
      bothWays: 'Double sens',
      removeEdge: 'Retirer',
      edgeTitle: 'Liaison',
      edit: 'Modifier',
      renameGroup: 'Renommer',
      openNote: 'Ouvrir',
      openLink: 'Ouvrir',
      duplicate: 'Dupliquer',
      delete: 'Supprimer',
      group: 'Groupe',
      card: 'Carte',
    },
    zoomIn: 'Zoom avant',
    zoomOut: 'Zoom arrière',
    fitToScreen: 'Ajuster à l’écran (Maj+1)',
    emptyTitle: 'Canvas vide',
    emptyHint: 'Double-cliquez pour créer une carte, ou glissez une note depuis le panneau.',
    emptyCard: 'Carte vide',
    tooLarge: 'Le canvas a dépassé la limite de {max} caractères : les dernières modifications ne sont pas enregistrées. Supprimez des cartes ou raccourcissez leur texte, et exportez le fichier pour ne rien perdre.',
    dragToConnect: 'Glissez pour relier',
    edit: 'Modifier',
    centre: 'Centrer',
    centreVertical: 'Centrer verticalement',
    newCard: 'Nouvelle carte',
    addNote: 'Ajouter une note',
    newGroup: 'Nouveau groupe',
    settings: 'Réglages du canvas',
  },
  usage: {
    heading: 'Utilisation du compte',
    todayCharge: 'Coût du jour',
    badge: { admin: 'Admin', prepaid: 'Prépayé', subscribed: 'Forfait' },
    quota: {
      admin: 'Quota (admin)',
      daily: 'Quota quotidien',
      over: 'Quota dépassé',
      near: 'Proche de la limite',
      used: 'Utilisé : {percent} %',
      left: '{percent} % restant',
    },
    meter: {
      direction: 'Ce que montrent les barres',
      used: 'Utilisé',
      left: 'Restant',
    },
    scope: {
      storage: 'Vos notes et pièces jointes',
      human: 'Blocs et contenus que vous enregistrez dans l’éditeur',
      agent: 'Commandes CLI et appels d’outils MCP',
    },
    remaining: {
      label: 'actions d’écriture restantes aujourd’hui',
      noCap: 'Votre forfait couvre votre écriture, sans plafond quotidien.',
      admin: 'Aucun plafond de quota sur ce compte.',
      agents: '{left} opérations d’agent restantes aujourd’hui',
    },
    renewal: {
      now: 'Renouvellement maintenant',
      momentarily: 'Renouvellement imminent',
      in: 'Renouvellement dans {duration}',
      at: '{utc} ({local} chez vous)',
    },
    duration: {
      hours: '{hours} h {minutes} min',
      hoursOnly: '{hours} h',
      minutes: '{minutes} min',
      seconds: '{seconds} s',
    },
    wall: {
      soft: 'Vous êtes à {percent} % du quota d’écriture du jour : il reste {left}. Renouvellement à {utc} ({local} chez vous).',
      heaviest: 'Les notes les plus lourdes :',
      balance: 'Votre solde : {amount}',
    },
    cost: {
      title: 'Coût du jour : {amount}',
      none: 'Aucun coût aujourd’hui : toute votre utilisation tient dans le quota.',
      margin: 'Comprend {amount} de marge de l’app.',
      writes: 'Écritures',
      reads: 'Lectures',
      deletes: 'Suppressions',
      storage: 'Stockage',
      pitr: 'Restauration à un instant donné',
      backup: 'Sauvegardes',
      egress: 'Transfert',
    },
    storage: 'Stockage',
    operations: 'Opérations',
    humanOps: 'Votre écriture',
    agentOps: 'Agents',
    unlimited: 'Illimité',
    quotaAdminHint:
      'Compte admin : aucun plafond de quota et aucun coût. La lecture de vos données est toujours autorisée.',
    quotaHint:
      'Le quota se renouvelle chaque jour : {storage} de stockage, {human} actions d’écriture et {agent} opérations d’agents.',
    rules: {
      reads: 'La lecture de vos propres notes n’est jamais facturée, même quota épuisé.',
      agents:
        'Vos agents utilisent la même allocation quotidienne : {agent} opérations par jour, sans jamais toucher à vos {human} actions d’écriture.',
      realtime:
        'La collaboration en temps réel est le mode payant : le forfait gratuit édite en mode léger, sans présence.',
    },
    chargeTitle: 'Détail du coût du jour',
    chargeServerHint:
      'Le serveur a compté {used} opérations sur {quota} aujourd’hui ; le coût ci-dessus est prélevé sur le solde.',
    chargeHint:
      'Vous payez l’utilisation au-delà du quota quotidien. L’utilisation comprise dans le quota est gratuite.',
    group: {
      content: 'Contenu',
      sync: 'Synchronisation',
      server: 'Serveur',
      origin: 'Aujourd’hui, par origine',
    },
    stat: {
      notes: 'Notes',
      folders: 'Dossiers',
      storage: 'Stockage',
      writes: 'Écritures',
      reads: 'Lectures',
      deletes: 'Suppressions',
      sent: 'Envoyé',
      received: 'Reçu',
      countedOps: 'Opérations comptées',
      ownEdits: 'Vos modifications',
      agentRuns: 'Exécutions d’agent',
      syncEvents: 'Événements en temps réel',
    },
    tabs: {
      usage: 'Utilisation',
      balance: 'Solde',
      diagnostics: 'Diagnostic',
    },
    diagnostics: {
      title: 'Cet onglet',
      heap: 'Mémoire utilisée',
      heapUnavailable: 'non disponible dans ce navigateur',
      heapOf: 'sur {limit}',
      domNodes: 'Nœuds DOM',
      openNotes: 'Notes ouvertes (session Yjs)',
      pendingBodies: 'Contenus non migrés',
      pendingNone: 'aucun',
      pendingListed: '{count} · {size} dans la liste',
      cache: 'Cache du navigateur',
      cacheUnavailable: 'non disponible',
      persistence: 'Brouillon local',
      persistenceGranted: 'conservé par ce navigateur',
      persistenceDefault: 'supprimable (pas encore demandé)',
      persistenceDenied: 'supprimable (refus du navigateur)',
      migrate: 'Migrer les contenus maintenant',
      refresh: 'Actualiser',
    },
    balance: {
      title: 'Solde prépayé',
      notLoaded: 'Non chargé',
      notLoadedHint:
        'Le solde arrive avec les données du compte. S’il reste vide, vérifiez la connexion ' +
        'et rouvrez cette fenêtre.',
      available: 'Solde disponible',
      lowWarning:
        'Votre solde est inférieur à {amount}. Rechargez pour continuer à synchroniser une fois le quota quotidien gratuit épuisé ; votre texte reste enregistré sur cet appareil.',
      model: 'Modèle',
      modelAdmin: 'Admin (aucun coût)',
      modelPrepaid: 'Utilisation quotidienne prépayée',
      modelSubscribed: 'Forfait mensuel',
      today: 'Coût du jour',
    },
    plan: {
      title: 'Forfait mensuel',
      price: '{price} / mois',
      none: '5 $US par mois couvrent votre propre écriture, la collaboration en temps réel et la synchronisation de bureau, sans plafond quotidien ni recharge. Les agents restent prépayés et facturés à l’opération.',
      subscribe: 'S’abonner pour {price}/mois',
      manage: 'Gérer l’abonnement',
      activeUntil: 'Actif jusqu’au {date}',
      renews:
        'Renouvelé chaque mois. Vous pouvez résilier à tout moment ; le forfait reste actif jusqu’à la fin de la période.',
      grace:
        'Le dernier paiement a échoué. Votre forfait reste actif jusqu’au {date} : mettez la carte à jour pour le conserver.',
      cancelled:
        'Résilié. Votre forfait reste actif jusqu’au {date}, puis passe au quota quotidien gratuit.',
      expired: 'Le forfait a pris fin le {date}. Vous êtes de nouveau au quota quotidien gratuit.',
      expiry:
        'À la fin du forfait, rien n’est supprimé : la lecture et l’exportation restent possibles, et l’écriture revient au quota quotidien gratuit ({storage}, {human} actions d’écriture par jour).',
      unavailable:
        'Les abonnements ouvriront quand les paiements par carte seront activés dans cette version.',
      state: {
        active: 'Actif',
        grace: 'Échec du paiement',
        cancelled: 'Résilié',
        expired: 'Terminé',
      },
    },
    topUp: {
      pack: 'Recharger {amount}',
      other: 'Autre montant',
      submit: 'Recharger',
      hint: 'Le solde expire au bout de 24 mois. Le coût est prélevé chaque jour sur le solde et ne couvre que l’utilisation au-delà du quota quotidien ; les comptes admin ne paient pas. Vous pouvez ajouter n’importe quel montant entre {min} et {max} : le solde est crédité quand le paiement est confirmé.',
      range: 'Le montant doit être compris entre {min} et {max}.',
      requested: 'Demande de {amount} envoyée. Le solde sera crédité une fois le paiement confirmé.',
    },
    footer:
      'Calculé avec les tarifs publics de Firestore Standard (États-Unis) : {reads}/100 000 lectures, {writes}/100 000 écritures et {deletes}/100 000 suppressions. Le coût est celui du jour : l’utilisation au-delà du quota quotidien, marge de l’app comprise. Le stockage comprend le PITR et la sauvegarde, au prorata des octets stockés. Le serveur mesure ce qui est facturé. Polar traite les paiements par carte.',
  },
  renameTag: {
    heading: 'Renommer l’étiquette',
    from: 'Étiquette actuelle',
    to: 'Nouvelle étiquette (fusionnée si elle existe déjà)',
    hint: 'Les notes que vous pouvez modifier sont réécrites. Celles où vous ne pouvez pas écrire restent telles quelles.',
    submit: 'Renommer',
  },
  agents: {
    heading: 'Agents connectés',
    intro:
      'Chaque session CLI qui se connecte avec votre compte apparaît ici. Renommez-la depuis l’app ou avec `firemd name` ; l’id ne change jamais. Le guide de l’agent se trouve sur',
    giveTitle: 'À donner à votre agent',
    giveHelp:
      'Copiez le prompt et collez-le dans votre agent. Il lit le guide et ne vous demande que ce qu’il ne peut pas obtenir seul.',
    copyPrompt: 'Copier le prompt',
    copied: 'Copié',
    copyFailed: 'Copie impossible. Sélectionnez le texte et copiez-le à la main.',
    syncTitle: 'Apps de bureau',
    syncApp:
      'Vous voulez synchroniser vos notes avec un dossier local, sur votre ordinateur ou votre téléphone, sans agent ?',
    syncAppLink: 'Téléchargez les apps de bureau.',
    listError:
      'Impossible de charger la liste : {message}. Si vous venez de mettre l’app à jour, les nouvelles règles ne sont pas encore publiées.',
    empty:
      'Aucun agent pour le moment. Installez la CLI et lancez `firemd login` : l’agent s’enregistre tout seul.',
    never: 'jamais utilisé',
    justNow: 'à l’instant',
    minutesAgo: 'il y a {count} min',
    hoursAgo: 'il y a {count} h',
    yesterday: 'hier',
    daysAgo: 'il y a {count} jours',
    nameOf: 'Nom de {name}',
    saveName: 'Enregistrer le nom',
    renameOf: 'Renommer {name}',
    anonTitle: 'Associer un agent anonyme (facultatif)',
    anonHelp:
      '`firemd login --agent` crée un compte séparé au lieu d’utiliser le vôtre. Ce compte ne voit que le dossier que vous lui donnez, et vous pouvez le lui retirer depuis Partager.',
    uidLabel: 'Uid de l’agent (affiché par `firemd whoami`)',
    uidPlaceholder: 'ex. Xk2mQ9vT4bLpR7sN1cZ8hJ3dF5gA',
    uidInvalid: 'L’uid comporte 28 caractères. Copiez-le depuis `firemd whoami`.',
    pickFolder: 'Choisir un dossier',
    folder: 'Dossier',
    role: 'Autorisation de l’agent',
    createFolderFirst: '(créez d’abord un dossier)',
    linked: 'C’est fait : l’agent peut maintenant {action} « {folder} ».',
    actionEdit: 'modifier',
    actionRead: 'lire',
    link: 'Associer',
  },
  sortDialog: {
    heading: 'Trier « {name} »',
    inheritHint:
      'Les dossiers créés dans celui-ci héritent du tri, sauf si vous leur en donnez un autre.',
    manualHint: 'Utilisez Monter et Descendre pour déplacer dossiers et notes.',
    updatedHint: 'Les plus récentes d’abord.',
    createdHint: 'Les plus anciennes d’abord.',
    nameHint: 'De A à Z.',
  },
  move: {
    heading: 'Déplacer « {name} »',
    hint: 'Une fois déplacée, la note utilise les autorisations du dossier de destination.',
    noFolder: 'Aucun dossier',
    noFolderHint: 'Vous uniquement',
    folder: 'Dossier',
    empty: 'Vous n’avez pas encore de dossier.',
  },
  themeDialog: {
    heading: 'Apparence',
    presets: 'Thèmes prêts à l’emploi',
    presetsGroup: 'Thèmes',
    tabColors: 'Couleurs',
    tabTypeface: 'Police',
    typefaceNote: 'Texte des notes',
    typefaceUi: 'Interface',
    typefaceSans: 'Sans',
    typefaceSerif: 'Serif',
    typefaceOldStyle: 'Ancienne',
    typefaceHybrid: 'Hybride',
    typefaceMono: 'Mono',
    mix: 'Mélanger',
    mixHint: 'Prenez le fond d’un thème et l’accent d’un autre.',
    advanced: 'Avancé',
    advancedHint:
      'Ce que vous ne touchez pas est recalculé pour que le texte, les bordures et les avertissements restent lisibles. L’autre apparence découle du même design.',
    clearOverrides: 'Effacer mes réglages de couleur',
    reset: 'Réinitialiser « {name} »',
    background: 'Fond',
    backgroundHint: 'La couleur de base des barres et de la liste.',
    accent: 'Accent',
    accentHint: 'Sélection, liens et boutons.',
    tokenLabels: {
      bg: 'Fond général',
      bg2: 'Panneaux',
      bg3: 'Rails et champs',
      page: 'Feuille de la note',
      text: 'Texte',
      muted: 'Texte secondaire',
      border: 'Bordures',
      accent: 'Accent',
      accentInk: 'Accent sur le texte',
      accentSolid: 'Boutons pleins',
      danger: 'Erreurs',
      success: 'Confirmations',
      warning: 'Avertissements',
    },
    tokenHints: {
      bg2: 'Liste latérale, barres et cartes.',
      bg3: 'Lignes actives, champs et onglets.',
      page: 'La feuille sur laquelle vous écrivez.',
      text: 'Titres et paragraphes.',
      muted: 'Dates, indications et étiquettes estompées.',
      border: 'Séparateurs et contours.',
      accent: 'Sélection, focus et liens.',
      accentInk: 'L’accent quand il s’agit de texte.',
      accentSolid: 'L’accent en aplat, avec du texte blanc.',
      danger: 'Suppression, erreurs et problèmes de connexion.',
      success: 'Enregistrement et confirmations.',
      warning: 'Avertissements et limites.',
    },
    families: {
      surfaces: 'Surfaces',
      text: 'Texte',
      borders: 'Bordures',
      accent: 'Accent',
      states: 'États',
    },
    resetToken: 'Revenir à la couleur d’origine : {label}',
    resetTokenShort: 'Revenir à l’original',
    suggested: 'Couleurs suggérées : {label}',
  },
  editor: {
    connecting: 'Connexion…',
    readOnly: 'Lecture seule',
    toolbar: 'Mise en forme',
    heading1: 'Titre 1',
    heading2: 'Titre 2',
    bold: 'Gras',
    italic: 'Italique',
    list: 'Liste',
    quote: 'Citation',
    openWikilinkHint: 'Cmd/Ctrl+clic ou Cmd/Ctrl+Entrée ouvre « {target} »',
  },
  drop: {
    left: 'Diviser à gauche',
    right: 'Diviser à droite',
    top: 'Diviser en haut',
    down: 'Diviser en bas',
    center: 'Déplacer ici',
  },
  crumbs: {
    folderOf: 'Dossier de la note',
  },
  guest: {
    /** The note a visitor finds on their first visit: see `en.ts`. */
    welcomeTitle: 'Bienvenue sur FireMD',
    welcomeBody:
      'FireMD est un éditeur Markdown collaboratif en temps réel : des notes qui se comportent ' +
      'comme des fichiers, pas comme un document propriétaire. Ce que vous écrivez ici reste ' +
      'dans ce navigateur jusqu’à ce que vous vous connectiez.\n\n' +
      '**Ce que ça fait**\n\n' +
      '- **Collaboration** : deux personnes écrivent dans le même paragraphe sans se gêner (CRDT). Les curseurs et les sélections sont partagés.\n' +
      '- **Dossiers et autorisations** : Propriétaire, Peut modifier, Lecture seule — par dossier et par note. Retirer un accès prend effet immédiatement.\n' +
      '- **Des agents, à vos conditions** : `firemd ls`, `firemd cat`, `firemd patch --etag …` et un serveur MCP, avec exactement les autorisations que vous accordez.\n' +
      '- **Portable** : votre Markdown reste du Markdown. Titres, listes, tableaux, blocs de code, propriétés. Exportez le vault quand vous voulez, une fois votre compte connecté (c’est gratuit).\n\n' +
      '**Pour qui**\n\n' +
      'Les personnes qui écrivent déjà en Markdown, les petites équipes qui partagent un ' +
      'dossier de notes, et quiconque veut qu’un agent travaille sur ses notes sans lui ' +
      'confier un compte. C’est une app web, et les notes que vous avez déjà ouvertes ' +
      'continuent de fonctionner hors ligne.\n\n' +
      '**Combien ça coûte**\n\n' +
      'L’offre gratuite comprend 100 Mo de stockage, 6 000 actions d’écriture et 700 opérations ' +
      'd’agents par jour, sans carte bancaire. Au-delà, vous payez avec un solde prépayé acheté ' +
      'par packs de 5 ou 20 dollars, à des prix unitaires publiés. Il n’y a pas ' +
      'd’abonnement.\n\n' +
      '**Pour en savoir plus**\n\n' +
      '- Forfaits et tarif à l’unité : `/pricing`\n' +
      '- Le guide de l’agent, la CLI et le serveur MCP : `/agent.md`\n' +
      '- Conditions, confidentialité et remboursements : `/terms`, `/privacy`, `/refund`\n\n' +
      'Connectez-vous depuis le menu en forme d’engrenage pour garder ces notes dans votre compte ' +
      'et les partager. Vous pouvez supprimer cette note quand vous voulez ; le quota gratuit ' +
      'vous appartient de toute façon.',
    storeSaved: 'Enregistré dans votre compte : notes ({notes}), dossiers ({folders}).',
    storeSaveFailed:
      'Impossible d’enregistrer votre espace local. Il se trouve toujours dans ce navigateur.',
    save: 'Enregistrer dans mon compte',
    signIn: 'Se connecter avec Google',
    dialogTitle: 'Enregistrer votre brouillon ?',
    dialogBody:
      'Vous avez écrit ceci avant de vous connecter. Enregistrez-le dans votre compte pour le conserver et le partager.',
    dialogKeep: 'Enregistrer dans mon compte',
    dialogDiscard: 'Abandonner',
    saved: 'Brouillon enregistré dans votre compte.',
    saveFailed: 'Impossible d’enregistrer le brouillon. Réessayez.',
    localBadge: 'Local',
  },
  firstVisit: {
    label: 'À propos de FireMD',
    name: 'FireMD — notes Markdown collaboratives',
    tagline: 'Des dossiers, des autorisations et un agent qui peut écrire en les respectant.',
    tour: 'Qu’est-ce que c’est ?',
    pricing: 'Tarifs',
    dismiss: 'Fermer',
  },
  gate: {
    importTitle: 'Connectez-vous pour importer vos notes',
    exportTitle: 'Connectez-vous pour exporter vos notes',
    body:
      'L’importation et l’exportation font passer un vault entier par le serveur, il faut donc un compte. La connexion avec Google est gratuite, prend un clic et ne demande aucune carte.',
    freeQuota:
      'Le quota gratuit est généreux : {storage} de stockage, {human} actions d’écriture et {agent} opérations d’agents par jour, sans abonnement.',
    notNow: 'Pas maintenant',
  },
  autocomplete: {
    wikilinks: 'Lier à une note',
    tags: 'Insérer une étiquette',
    createNote: 'Créer',
  },
  trash: {
    title: 'Corbeille',
    openAria: 'Ouvrir la Corbeille ({count} notes)',
    retentionHint: 'Les notes supprimées restent ici pendant {days} jours avant d’être supprimées définitivement.',
    empty: 'La Corbeille est vide.',
    daysLeftOne: 'Supprimée dans {count} jour',
    daysLeftOther: 'Supprimée dans {count} jours',
    restore: 'Restaurer',
    restoreAria: 'Restaurer « {title} »',
    deleteForever: 'Supprimer définitivement',
    deleteForeverAria: 'Supprimer définitivement « {title} »',
    emptyAction: 'Vider la corbeille',
    emptying: 'Vidage…',
    close: 'Fermer',
  },
  convertFolder: {
    encryptTitle: 'Chiffrer «\u00a0{name}\u00a0»',
    resumeTitle: 'Reprendre le chiffrement de «\u00a0{name}\u00a0»',
    decryptTitle: 'Déchiffrer «\u00a0{name}\u00a0»',
    encryptBody:
      'Chiffre les notes une par une et supprime les anciens formats en clair. Vous pouvez arrêter et reprendre à tout moment. Avec {days} jours de PITR et sauvegardes, ce dossier sera entièrement chiffré à partir du {date}.',
    decryptBody:
      'Déchiffre les notes une par une et retire le chiffrement du dossier.',
    encryptAction: 'Chiffrer le dossier',
    resumeAction: 'Reprendre le chiffrement',
    decryptAction: 'Déchiffrer le dossier',
    stop: 'Arrêter',
    done: 'Terminé',
    progress: 'Conversion de la note {done} sur {total}…',
    paused: 'En pause après {count} notes converties. Aucune donnée perdue.',
    encryptDone: '{count} notes converties. Entièrement chiffré à partir du {date}.',
    decryptDone: '{count} notes reconverties en clair.',
  },
}
