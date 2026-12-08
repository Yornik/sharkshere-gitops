# The AniList plugin matched live-action series and replaced their posters

**Date:** 2026-12-08
**Component:** Jellyfin, Shows library, AniList plugin 15.0.0.0
**Severity:** low. Wrong posters and tags on 5 series, and 1 series split into 6 entries. No loss of data.

## Effect

Mr. Robot (2015) showed the poster of 미스터 로봇, a Korean CGI animation, and the tag `Full CGI`. Its external links listed AniList.

A scan of the 132 series in the Shows library found an AniList ID on 22 entries. 10 of those were not anime:

| Series | AniList tags it got |
|---|---|
| Mr. Robot | Full CGI |
| Chucky (6 entries) | Kids, Animals, Classic Literature and more |
| It's a Sin | Demons, Monster Girl, Nudity |
| The Littles | Historical, Slavery, Tragedy. Year 1961 instead of 1983. No TVDB ID. |
| Gadget Boy | Anime, Mecha. No TVDB ID. |

Chucky showed as 6 series. Each download folder in `/media/series` was its own series: 2 season packs and 4 single episodes of season 3, from before Sonarr managed the title.

## Cause

1. The AniList plugin searches AniList by title for each series that has no AniList ID. It does this for every series in the library, not only for anime.
2. AniList also lists animation that is not Japanese, such as Korean CGI films. A title that matches one gets its ID.
3. The Shows library listed AniList first for series and season images and for episode metadata. Its poster won over the TVDB poster.
4. Tags from AniList filled the empty Tags field, because TVDB gives no tags.

`docs/tech/README.md` said "AniList only answers for anime". That was not true.

A full metadata refresh attaches the AniList ID again, even with TVDB first. Seen on 2026-12-08 for The Littles, right after its TVDB match: 12 AniList tags came back.

## Correction

These actions are in the Jellyfin configuration and database, not in git.

1. In the Shows library options, move AniList behind TheTVDB in 4 lists through `POST /Library/VirtualFolders/LibraryOptions`:

| Type | Metadata | Images |
|---|---|---|
| Series | TheTVDB, AniList, The Open Movie Database (unchanged) | TheTVDB, AniList, TheMovieDb |
| Season | TheTVDB, TheMovieDb (unchanged) | TheTVDB, AniList, TheMovieDb |
| Episode | TheTVDB, AniList, TheMovieDb, The Open Movie Database | unchanged |

2. For Mr. Robot, It's a Sin and Chucky: remove the AniList ID, empty Tags, lock the field `Tags`, and replace all images.
3. For The Littles and Gadget Boy: apply the TVDB match with Identify (TVDB 71665, The Littles, 1983; TVDB 71864, Gadget Boy and Heather, 1995), then do step 2.
4. Add Chucky to Sonarr (TVDB 349415, not monitored, no search). Move its 20 episodes with Manual Import into `Chucky (2021) [tvdbid-349415]`. Move the 3 featurettes into `Season 01/featurettes` and `Season 02/featurettes`. Delete the 11 `.txt` and `.nfo` files of the torrent sites and the 6 empty folders. Rescan the library. The new entry got AniList tags at its first scan, so do step 2 for it too.

After the correction 12 series have an AniList ID, and all 12 are anime.

## Prevention

- TVDB comes first in every list, so an AniList match can no longer replace a poster or episode metadata.
- A new live-action series can still get a wrong AniList ID and AniList tags at its first scan. Lock Tags on it as in step 2. A separate Anime library, with AniList only there, stops this. It needs a separate root folder in Sonarr.
- To find wrong matches, list the series with an AniList ID and read their genres and tags:

```
GET /Items?IncludeItemTypes=Series&Recursive=true&Fields=ProviderIds,Tags,Genres
```

## Evidence

- The screenshot of the Mr. Robot page on 2026-12-08: the Korean poster, `Tags: Full CGI`, AniList in the external links.
- The library options before the change: Series images `AniList, TheTVDB, TheMovieDb`; Season images the same; Episode metadata `AniList, TheTVDB, TheMovieDb, The Open Movie Database`.
- The scan of the Shows library, with the tags in the table under Effect.
- The poster of Mr. Robot after step 2, read from `/config/metadata/library/48/486ecc9a357045f889d02e44b438eb14/poster.jpg`: the TVDB poster with Rami Malek.
- The Sonarr command `ManualImport`: `Manually imported 20 files`.
