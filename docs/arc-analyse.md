# Arc für Windows: Befund

Stand: 15.12.2026 · Untersucht: Arc 1.136.0.599 für Windows (Store-Paket)

Dieses Dokument hält fest, wie Arc gebaut ist und wie es seine Daten ablegt. Es ist die Grundlage für den Arc-Import in `apps/desktop-js` und eine Ideensammlung für Aven.

## Wie untersucht wurde

- Angeschaut wurden die installierten Dateien, die Danksagungsliste `Credits.html` und der Aufbau der eigenen Arc-Daten: Feldnamen und Typen, keine Inhalte.
- **Nicht gemacht:** `Arc.dll` oder `ArcCore.dll` dekompilieren und Dateien von Arc übernehmen (Icons, Klänge, Animationen, Schriften, Listen). Arc ist proprietär („All rights reserved“), und das README schliesst einen inoffiziellen Arc-Nachbau aus.
- Ideen und Verhalten dürfen Vorbild sein. Aven setzt sie in eigenen Worten und mit eigenen Regeln um.
- Der Import liest die Daten des Nutzers auf dessen eigenem Gerät, damit er sie mitnehmen kann. Arc bleibt dabei unverändert.

## Aufbau

| Teil | Befund |
|---|---|
| Grösse | 725 MB, 1 448 Dateien |
| Engine | Chromium 159.0.8154.59 als eine Bibliothek `ArcCore.dll` (297 MB) |
| Oberfläche | Swift 6 mit WinUI 3 (Windows App SDK 2.0); Arcs eigener Code kompiliert in `Arc.dll` (80 MB) |
| App-Gerüst | Swift Composable Architecture |
| Daten | JSON-Dateien und GRDB (SQLite) |
| Konto und Sync | Firebase mit Firestore |
| Überwachung | Sentry, Datadog, Segment; Feature-Flags vermutlich über LaunchDarkly |
| Animationen | Lottie, fünf Stück (Logo, Smiley, Sonne und Mond im Farbeditor) |
| Updates | App-Installer-Feed, Prüfung alle 8 Stunden |

Die Funktionen liegen in Modulen mit sprechenden Namen, etwa `StorableSidebar`, `SpaceStyleEditor`, `BoostsEditor`, `CommandBar`, `ImportFeature`, `BlockListClient` und `TopDomains`. `Credits.html` nennt 87 Open-Source-Bausteine.

Zum Vergleich: `apps/desktop-js` bringt mit Electron 39.8.10 Chromium 142 mit, `apps/desktop` mit Electron 45.2.2 Chromium 156. Arc ist damit 3 bis 17 Hauptversionen voraus.

## Datenablage

Windows: `%LOCALAPPDATA%\Packages\TheBrowserCompany.Arc_<id>\LocalCache\Local\Arc\`
macOS: `~/Library/Application Support/Arc/`

| Datei | Inhalt |
|---|---|
| `StorableSidebar.json` | Spaces, angeheftete und offene Tabs, Ordner, Favoriten, Farben |
| `StorableArchiveItems.json` | Archivierte Tabs mit Grund, Zeitpunkt und Herkunfts-Space |
| `StorableWindows.json` | Fenster: Grösse, aktiver Space, aufgeklappte Ordner, Split View, letzte Aktivität je Tab |
| `StorableArchive.json` | Beginn der automatischen Archivierung |
| `StorableLiveData.json` | Daten der Live-Ordner, etwa von GitHub |
| `StorableCommandBarAdditionalRanking.json` | Gewichtung der Befehlsleiste. **Enthält eingetippte Suchbegriffe als Schlüssel** |
| `StorableAuthState.json`, `StorableFirebaseEncryptionKey.json` | Anmeldung und Schlüssel. **Nicht lesen** |

Bei jedem Start legt Arc von jeder Datei eine Kopie mit Datum im Namen an. Eine leere Datei `UncleanShutdownSentinel` zeigt beim nächsten Start, ob Arc sauber beendet wurde.

### StorableSidebar.json

- **Zeitpunkte** sind Sekunden seit dem 1. Januar 2001 (Apple-Zeitrechnung), nicht seit 1970.
- **Collections** stehen abwechselnd als `[id, Objekt, id, Objekt, …]`. Jedes Objekt trägt seine `id` zusätzlich selbst.
- `sidebar.containers` beginnt mit `{ global }`, dann folgt das Hauptfenster. Jedes Little-Arc-Fenster steht als eigener Container dahinter, markiert durch einen vorangehenden Eintrag `{ littleBrowser }`.
- **Elemente** (`items`) bilden einen Baum über `parentID` und `childrenIds`. `data` sagt, was ein Element ist:

| `data` | Bedeutung |
|---|---|
| `tab` | Tab mit `savedURL`, `savedTitle`, `timeLastActiveAt`; ein eigener Name steht im Element unter `title` |
| `list` | Ordner; mit `automaticLiveFolderData` ein Live-Ordner, den Arc selbst aus einer Quelle füllt |
| `splitView` | Split View mit `layoutOrientation` und Breiten |
| `itemContainer` | Wurzel: `spaceItems` (angeheftet oder offen eines Space) oder `topApps` (Favoriten eines Profils) |

- **Space:** `title` (fehlt beim Standard-Space), `containerIDs` als `["pinned", id, "unpinned", id]`, `profile` (`default` oder `custom` mit eigenem Chromium-Profil), `customInfo.iconType` (Symbol oder Emoji) und `customInfo.windowTheme`.
- **Favoriten** gehören zum Profil, nicht zum Space: `topAppsContainerIDs` als `[{default}, id, {custom}, id, …]`. Spaces mit demselben Profil teilen sich die Favoriten.
- **Farben:** Arc speichert eine abgeleitete Palette. `primaryColorPalette` enthält `tintedLight`, `midTone`, `shaded`, `shadedDark`; `semanticColorPalette` je für Hell und Dunkel Hintergrund, Schrift in drei Stufen, Hover und Kontrastgrenzen. Der Hintergrund ist eine Farbe oder ein Verlauf mit Körnung (`intensityFactor`, `noiseFactor`) sowie `isVibrant` und `contentOverBackgroundAppearance`. Werte sind `extendedSRGB` und können ausserhalb von 0 bis 1 liegen.
- **Sync:** Jedes Feld trägt `lastChangeDate` und `lastChangedDevice`, jedes Element sein `originatingDevice`. Gelöschte Elemente stehen in `unacknowledgedItemDeletions`, bis der Server sie bestätigt.

## Mitgelieferte Regeln

| Datei | Inhalt | Idee für Aven |
|---|---|---|
| `web_content_behavior.json` | Seiten, die nie schlafen gelegt werden; wo Bild-im-Bild automatisch kommt oder verboten ist; Regeln, um Titel zu kürzen (Gmail, Kalender, LinkedIn …) | Eigene Ausnahmeliste fürs Archivieren und Schlafenlegen; eigene Titelregeln |
| `command_bar_behavior.json` | Seiten, deren Vorschläge nach Titel und Host zusammengefasst werden | Doppelte Vorschläge zusammenfassen |
| `TopDomains.json` | 458 bekannte Seiten mit Namen | Eigene Liste für Vorschläge |
| `BlockListClient/manifest.json` | 45 öffentliche Filterlisten (EasyList, AdGuard, uBlock Origin, EasyPrivacy, regionale) und eine eigene | Dieselben öffentlichen Listen direkt bei ihren Quellen beziehen |

## Der Import in Aven

Ort: „Datenschutz & meine Daten“ → „Aus Arc übernehmen“. Code: `apps/desktop-js/src/main/arc-import.js`.

| Arc | Aven |
|---|---|
| Space mit Name und Emoji | Space; Emoji vor dem Namen, unbenannte heissen „Arc-Space 1“ usw. |
| Space-Farbe (`midTone`) | Space-Farbe |
| Angeheftete Tabs, auch in Ordnern und Split Views | Angeheftete Tabs in Arcs Reihenfolge; Ordner und Split Views werden aufgelöst |
| Offene Tabs (auf Wunsch) | Offene Tabs; die Archiv-Frist beginnt beim Import |
| Favoriten | Lesezeichen; bereits vorhandene Adressen nicht doppelt |
| Archiv (auf Wunsch) | Archiv mit Arcs Zeitpunkt und, falls übernommen, dem Space |
| Live-Ordner, Little-Arc-Fenster | Nicht übernommen |
| Arc-, Chrome- und Erweiterungsseiten, `about:`, `blob:` | Nicht übernommen; nur was Aven selbst öffnet (http, https, file) |
| Eigenes Profil pro Space | Nicht übernommen, weil Aven die Login-Trennung (ADR 0002) noch nicht umsetzt; die Vorschau weist darauf hin |

- IDs bekommen das Präfix `arc-`. Arc-Namen mit Punkten wie `thebrowser.company.…` oder zu lange IDs werden zu einem festen Hash `arc_…`, weil der Sync-Server nur `[A-Za-z0-9_-]{1,64}` annimmt. Ein zweiter Import übernimmt nur, was noch fehlt.
- Tabs laden erst beim Anklicken, wie alle Tabs in Aven (ADR 0003).
- Die Vorschau zeigt nur Namen der Spaces und Zahlen, keine Adressen.

## Offene Punkte für Aven

- **Login-Trennung pro Space** (ADR 0002): Arcs `profile.custom` liesse sich dann direkt auf einen eigenen Login-Bereich abbilden.
- **Ordner für angeheftete Tabs:** Arc-Nutzer haben oft Dutzende Pins in Ordnern. Als Kacheln werden sie in Aven schnell unübersichtlich.
- **Icons:** Importierte Tabs zeigen Buchstaben, bis sie einmal geladen sind. Arcs Icon-Ablage (`SidebarItemsFaviconCache`) ist noch nicht untersucht.
- **Space-Farben** mit abgeleiteter Palette und Körnung, wie oben beschrieben, statt einer einzelnen Farbe.
