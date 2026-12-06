# Fuentes de imagen y vídeo REAL (no IA) sobre montaña, alpinismo y escalada para vídeos largos monetizados

Notas de investigación (diciembre de 2026). Contexto: canal de YouTube en español que monta los vídeos por código (ffmpeg/Remotion), no puede usar la API de Pexels y ya usa fotos de Wikimedia Commons. Regla general: **la licencia de cada fichero manda**. Hay que guardar la URL de origen y la licencia de cada recurso en un registro (CSV/JSON) junto al render.

---

## 1. Wikimedia Commons: categorías útiles, vídeo, competiciones y búsqueda a escala

### Takeaway
Commons tiene un fondo útil y verificable de fotos (Picos de Europa ~416 ficheros en la categoría raíz, Pirineos ~296, K2 78, Everest 78, historia del alpinismo 80) y, sobre todo, **vídeos WebM CC BY importados de Vimeo/YouTube** de calidad profesional (p. ej. un vídeo de Petzl con Chris Sharma en Céüse, 720p, CC BY 3.0). Hay algo de material de Copas del Mundo IFSC subido por particulares (Chamonix 2019, Múnich 2019), pero escaso; la propia IFSC NO licencia sus fotos con CC (solo uso editorial). La API funciona, pero penaliza las ráfagas: hay que ir despacio y con un User-Agent identificable.

### Cited Findings
- Tamaño de categorías (consulta a la API `prop=categoryinfo`, 6-12-2026; las cifras son solo de la categoría raíz, sin contar subcategorías): `Category:Picos de Europa` 416 ficheros + 15 subcategorías; `Category:Pyrenees` 296 ficheros + 40 subcat.; `Category:K2` 78 + 12 subcat.; `Category:Mount Everest` 78 + 21 subcat.; `Category:History of mountaineering` 80 + 12 subcat.; `Category:1924 British Mount Everest expedition` 10 ficheros; `Category:El Capitan` 83 + 6 subcat.; `Category:Lead climbing` 107; `Category:Sport climbing` 34 + 5 subcat.; `Category:Speed climbing` 7; `Category:Videos of climbing` 15 + 7 subcat.; `Category:Capra pyrenaica` 33 + 11 subcat.; `Category:Rupicapra pyrenaica` 28 + 5 subcat.; `Category:Photographs by Vittorio Sella` 5 subcategorías — [API de Commons](https://commons.wikimedia.org/w/api.php?action=query&prop=categoryinfo&titles=Category:Picos_de_Europa&format=json)
- La categoría `Category:Media contributed by the ETH-Bibliothek` tiene **60 466 ficheros** subidos por la ETH-Bibliothek de Zúrich (incluye mucha fotografía histórica suiza/alpina) — [API de Commons](https://commons.wikimedia.org/wiki/Category:Media_contributed_by_the_ETH-Bibliothek)
- Búsqueda `filetype:video climbing` en Commons: **708 resultados**. Ejemplos: «Chris Sharma - BACK in Céüse - Sport climbing and bolting in France.webm», «Flatanger - Daniel Woods and Dave Graham’s Return to sport climbing in Norway.webm», «Romain Desgranges - Sport climbing career tribute», «Speed Climbing - Sam Watson vs Julian David.webm», «Ice climbing - The SITTA project outtakes.webm», «Climbing Andalucia Sector Rajo de Mija», y vídeos de rocódromo («Indoor top rope climbing UIAA 5 Neoliet Essen») — [búsqueda en Commons](https://commons.wikimedia.org/w/index.php?search=filetype%3Avideo+climbing&ns6=1)
- `filetype:video mountaineering`: 40 resultados (p. ej. «Alpinisme - L'ENAM aux prises avec la face N du Cervin.webm», «Grintovec 2014.webm», «U.S. Army Troops Participate in Mountaineering Training in Kosovo»). `filetype:video Everest`: 46 (p. ej. «Mount Everest from a plane.webm», «Everest April 18th 2014 Massive Avalanche Sweeps.webm», renders 3D «Mount Everest orbit with the South Col route… PeakNav 3D terrain render»). `filetype:video chamois OR ibex`: 57 (muchos de íbices en el zoo de Liubliana, 2023) — [búsqueda en Commons](https://commons.wikimedia.org/w/index.php?search=filetype%3Avideo+Everest&ns6=1)
- Ejemplo verificado: «Chris Sharma - BACK in Céüse…webm» está bajo **CC BY 3.0**, autor **Petzl-sport**, origen Vimeo (vimeo.com/48791021), importado a Commons en 2019; **1280×720**, 8 min 59 s — [Commons, ficha del fichero](https://commons.wikimedia.org/wiki/File:Chris_Sharma_-_BACK_in_C%C3%A9%C3%BCse_-_Sport_climbing_and_bolting_in_France.webm)
- Competiciones: en Commons existen `Category:IFSC competitions`, `Category:IFSC Combined Qualifier Toulouse 2019`, `Category:2023 IFSC Sport Climbing Asian Olympic Qualifier`, `Category:IFSC people`, y ficheros como «IFSC Lead World Cup Chamonix 2019.webm», «Jessica Pilz - Qualification - IFSC World Cup Munich 2019 18.05.2019.webm», «Lucka Rakovec - Qualification - Boulder 4 - IFSC World Cup Munich 2019.webm», «Speed climbing at the Chamonix round of the IFSC Climbing World Cup 2012.jpg». `Category:Sport climbing at the 2024 Summer Olympics`: 6 ficheros + 2 subcat.; la de 2020 solo 2 subcategorías — [búsqueda en Commons](https://commons.wikimedia.org/w/index.php?search=IFSC+climbing+world+cup&ns6=1)
- La IFSC, en sus galerías propias, indica que las fotos son libres de derechos solo para **uso editorial**, que no concede derechos comerciales y que el copyright es de la IFSC; otras páginas indican «all rights reserved» — [IFSC Photos](https://www.ifsc-climbing.org/photos/ifsc-world-cup-seoul-2024-boulder)
- Rate limit observado: en esta investigación, ráfagas de ~20 peticiones seguidas a `api.php` devolvieron páginas HTML «Wikimedia Error» en lugar de JSON; agrupando hasta 50 títulos por petición (`titles=A|B|C`) con un User-Agent descriptivo sí respondió — [API de Commons](https://commons.wikimedia.org/w/api.php) (observación propia, 6-12-2026)

### Inferences
- Para el canal, el yacimiento más valioso de Commons no son las fotos sino los **vídeos CC BY de marcas y productoras de escalada importados de Vimeo/YouTube** (Petzl y similares). Se pueden localizar con `filetype:video` + palabra clave y filtrar por licencia con `prop=imageinfo&iiprop=extmetadata` (campos `LicenseShortName`, `Artist`, `Credit`) — sale todo lo necesario para generar automáticamente la línea de créditos.
- Mucho material IFSC en Commons procede de terceros (aficionados en la grada o importaciones de YouTube). Antes de usarlo, comprobar que el subidor es el autor real y no ha «relicenciado» vídeo de la retransmisión oficial; si la licencia de origen no es verificable, descartar.
- Algunos «vídeos de Everest» de Commons son **renders 3D o simulaciones** (PeakNav, «Immersive Simulated FPV Journey»). No son IA, pero tampoco son imagen real; etiquetarlos como «recreación» si se usan.
- Buenas prácticas técnicas: User-Agent con contacto, `maxlag=5`, lotes de 50 títulos, pausas de 1 s, descargar desde `upload.wikimedia.org` con las URL de `iiprop=url`, y para vídeo pedir los transcodificados (`/transcoded/…/…720p.vp9.webm`) si el original es enorme. CC BY-SA obliga a mencionar la licencia; para no arriesgarse con el «share-alike», mostrar siempre los créditos en pantalla y en la descripción.

### Gaps
- No pude listar las subcategorías de vídeo (p. ej. si existe «Videos of mountaineering» con otro nombre) porque la API me devolvió errores tras el límite de peticiones.
- No hay una política numérica oficial de rate limit verificada en esta sesión (las normas de API:Etiquette de MediaWiki no se consultaron).
- No pude confirmar las licencias de «IFSC Lead World Cup Chamonix 2019.webm» ni de los vídeos de Múnich 2019.

---

## 2. Internet Archive, cine de expediciones y noticiarios

### Takeaway
Las grandes películas de expediciones británicas (Noel 1922/1924) **no son material libre seguro**: el BFI las restauró y las distribuye (la de 1922 se puede ver gratis en BFI Player, pero eso no es una licencia). Las películas de montaña alemanas (Fanck, etc.) pueden ser dominio público en EE. UU. pero seguramente no en España. El material estadounidense de gobierno (NPS, NASA, ejército) sí es una vía segura.

### Cited Findings
- «The Epic of Everest» (1924, J. B. L. Noel) fue restaurada por el BFI National Archive en colaboración con Sandra Noel, hija del director; el BFI la vende en Blu-ray/DVD y la emite en BFI Player — [BFI: Restoring The Epic of Everest](https://www.bfi.org.uk/features/restoring-epic-everest)
- Silent Era indica titular de derechos «desconocido» y copias en poder del BFI — [Silent Era](https://silentera.com/PSFL/data/E/EpicOfEverest1924.html)
- No encontré una copia en archive.org de «The Epic of Everest»; la URL archive.org/details/the-epic-of-everest devolvió 404 — [archive.org](https://archive.org/details/the-epic-of-everest)
- «Climbing Mt Everest» (1922) se puede ver gratis en BFI Player — [BFI Player](https://player.bfi.org.uk/free/film/watch-climbing-mt-everest-1922-online); la Royal Geographical Society la cita entre las películas clave de sus colecciones — [RGS](https://www.rgs.org/our-collections/stories-from-our-collections/online-exhibitions/everest-through-the-lens)
- En Commons hay fotografías de la expedición de 1922 marcadas como dominio público en EE. UU. por publicación anterior a la fecha de corte, con aviso de que otras jurisdicciones tienen otras normas (p. ej. «John Noel with filming equipment, 1922.jpg») — [Wikipedia/Commons](https://en.wikipedia.org/wiki/File:John_Noel_with_filming_equipment,_1922.jpg)
- Commons tiene `Category:1924 British Mount Everest expedition` con 10 ficheros — [Commons](https://commons.wikimedia.org/wiki/Category:1924_British_Mount_Everest_expedition)
- Material de pago de archivo: Critical Past y Periscope Film venden clips históricos (p. ej. El Capitan); no son libres — [Critical Past](https://www.criticalpast.com/video/65675025637_National-Park_El-Capitan_3000-feet_Yosemite-National-Park)

### Inferences
- **Trampa clave para un canal español**: «dominio público» en archive.org suele significar «dominio público en EE. UU.» (obras publicadas antes de 1931 a fecha 2026). En España rige la vida del autor + 70 años, y +80 si el autor murió antes del 7-12-1987 (disposición transitoria de la LPI, según mi conocimiento previo, no verificada en esta sesión). Arnold Fanck murió en 1974, así que «Der Kampf ums Matterhorn» (1928) o «Der heilige Berg» (1926) estarían protegidas en España aunque sean dominio público en EE. UU. YouTube aplica reclamaciones a nivel global, así que el riesgo práctico es el Content ID de quien haya subido una restauración.
- Las restauraciones (BFI, Kino, etc.) añaden sus propios derechos (banda sonora nueva, intertítulos) y suelen estar en Content ID. No usar copias «restauradas» aunque la obra original sea antigua.
- Ruta más segura para lo histórico: **fotos fijas** antiguas de Commons/ETH/Library of Congress con etiqueta PD clara + movimiento Ken Burns en Remotion, en lugar de fragmentos de película.

### Gaps
- No verifiqué en esta sesión el estado de «Nanga Parbat 1953» (Hans Ertl), las películas de Nanga Parbat de 1934, «Der Kampf ums Matterhorn» ni Fanck en archive.org (la búsqueda no devolvió resultados).
- No verifiqué la colección Prelinger ni la Universal Newsreel en archive.org/National Archives (los noticiarios Universal están cedidos al dominio público en EE. UU., según conocimiento previo no verificado aquí). British Pathé es de pago/licencia (no verificado en esta sesión).
- Filmoteca Española, RTVE (archivo a la carta) y BNE no se investigaron por falta de presupuesto de búsqueda; se presupone que el archivo de RTVE NO tiene licencia abierta para reutilización comercial — **no verificado**.

---

## 3. Archivos nacionales e institucionales con licencias abiertas

### Takeaway
Las mejores fuentes abiertas para historia del alpinismo son la **ETH-Bibliothek (E-Pics)**: ~360 000 imágenes CC BY-SA 4.0 y ~143 000 de dominio público, descargables en alta resolución; la **NPS** (dominio público, incluida foto de Caldwell y Rodden en The Nose); y **NASA** (no sujeta a copyright en EE. UU., atribución recomendada). En España, el **IGN/CNIG (PNOA)** está bajo CC BY 4.0 con atribución tipo «PNOA 2025 CC-BY 4.0 scne.es».

### Cited Findings
- E-Pics Bildarchiv (ETH-Bibliothek): unos 560 000 imágenes digitalizadas consultables; descarga gratuita en resolución web y en JPG/TIFF de alta resolución; licencia individual por imagen; según una nota de 2024, 360 000 imágenes CC BY-SA 4.0 y 143 000 de dominio público — [compgen.de](https://www.compgen.de/?p=30594) (fuente secundaria; verificar cada imagen en [ba.e-pics.ethz.ch](https://ba.e-pics.ethz.ch))
- La ETH-Bibliothek sube imágenes CC BY-SA a Commons desde el verano de 2021 — [Commons: User:ETH-Bibliothek](https://commons.wikimedia.org/wiki/User:ETH-Bibliothek); la categoría tiene 60 466 ficheros — [Commons](https://commons.wikimedia.org/wiki/Category:Media_contributed_by_the_ETH-Bibliothek)
- El metadato de E-Pics también está publicado como conjunto de datos abiertos — [opendata.swiss](https://opendata.swiss/en/perma/ethz-mfa-epics@eth-bibliothek)
- El WSL/SLF publicó 28 000 fotos históricas de investigación forestal y de aludes — [SLF](https://www.slf.ch/en/news/historical-photos-published/) (licencia no verificada)
- NPS NPGallery: foto de Beth Rodden y Tommy Caldwell escalando en libre The Nose (El Capitan) marcada como dominio público — [NPGallery](https://npgallery.nps.gov/AssetDetail/2b1ef124-298b-4e37-890b-68479ebc60f3) (identificación según el resultado de búsqueda); vídeo de un geólogo de Yosemite sobre desprendimientos en Half Dome, dominio público, descargable en .mov — [NPGallery](https://npgallery.nps.gov/AssetDetail/5292ff26-4769-492a-a092-9993952efac1)
- NPS Grand Canyon y Death Valley tienen índices de B-roll en HD descritos como dominio público, «para cualquier uso» — [NPS GRCA B-roll](https://nps.gov/grca/learn/photosmultimedia/b-roll_hd_index.htm); [NPS DEVA B-roll](https://www.nps.gov/deva/learn/photosmultimedia/b-roll-footage.htm)
- Bancroft Library (UC Berkeley): grabación de 1996 de saltadores BASE en El Capitan; la biblioteca permite el uso libre de sus materiales digitalizados de dominio público (comprobar el estado de cada uno) — [Berkeley Digital Collections](https://digicoll.lib.berkeley.edu/record/153482)
- NASA: el contenido de NASA no está sujeto, en general, a copyright en EE. UU.; hay que reconocer a NASA como fuente; no se puede sugerir respaldo de NASA; logotipos (meatball/worm) restringidos; el material de terceros etiquetado con otro titular no queda cubierto; personas reconocibles pueden requerir permiso en usos comerciales — [NASA Images and Media Guidelines](https://www.nasa.gov/nasa-brand-center/images-and-media/)
- IGN/CNIG: el uso de sus productos implica aceptar una licencia compatible con CC BY 4.0 (Orden FOM/2807/2015), con identificador del producto y atribución según una tabla publicada en scne.es; existe forma abreviada y forma para obras derivadas («Obra derivada de…») — [Condiciones de licencia de uso IGN (PDF)](https://www.ign.es/resources/licencia/Condiciones_licenciaUso_IGN.pdf); [Política de datos IGN](https://www.ign.es/web/politica-datos)
- Ejemplo de atribución en metadatos: «Ortoimagen verdadera PNOA 2025 CC-BY 4.0 scne.es» — [CODSI/IDEE](https://www.idee.es/csw-codsi-idee/srv/api/records/spaignTrueOrto2025)
- El servicio WMTS del IGN combina Sentinel-2 y ortofotos PNOA de máxima actualidad — [IDEE](https://www.idee.es/csw-codsi-idee/srv/api/records/spaignwmts_pnoa-ma)

### Inferences
- E-Pics es probablemente la mejor fuente para «historia del alpinismo suizo/alpino» (Cervino, Eiger, Jungfrau, cabañas, guías). Si se usa CC BY-SA, poner crédito en pantalla «ETH-Bibliothek Zürich, Bildarchiv / Fotograf / CC BY-SA 4.0»; el share-alike afecta a la imagen adaptada, no al vídeo completo en la práctica habitual, pero conviene priorizar las imágenes de dominio público.
- PNOA + MDT del IGN permiten «vuelos» reales en 3D por Picos de Europa, Gredos, Pirineos o Montserrat con licencia clara y gratuita, renderizables en Blender/Cesium y sin las restricciones de Google Earth.
- NASA (ISS, Landsat, Earth Observatory) sirve para planos del Himalaya desde el espacio; atribución «NASA» y nunca usar el logo.

### Gaps
- No verifiqué directamente Smithsonian Open Access (la FAQ devolvió 403); según conocimiento previo es CC0, pero hay que comprobar el campo de licencia de cada objeto.
- No verificados en esta sesión: Library of Congress (colecciones «no known restrictions»), US National Archives (NARA), USGS, US Forest Service, Europeana (licencia por objeto), Biblioteca Nacional Suiza, BNE/Biblioteca Digital Hispánica, Flickr Commons («no known copyright restrictions»), Copernicus/Sentinel (según conocimiento previo, uso libre con atribución «Contains modified Copernicus Sentinel data [año]»), Copernicus DEM.

---

## 4. Webs de stock gratuitas (alternativas a Pexels)

### Takeaway
Pixabay y Coverr permiten uso comercial sin atribución en vídeos de YouTube, con prohibiciones comunes: no redistribuir el clip tal cual, no reclamarlo en Content ID y cuidado con marcas y personas reconocibles. En Videvo hay que mirar la etiqueta de cada clip (algunos son solo editoriales o exigen atribución). Mixkit tiene licencias distintas por tipo de recurso.

### Cited Findings
- Pixabay: uso gratuito, atribución no obligatoria, se puede modificar; prohibido vender/distribuir el contenido «standalone» (sin esfuerzo creativo), uso comercial de contenido con marcas reconocibles, uso inmoral/ilegal especialmente con personas reconocibles, uso engañoso; el usuario debe comprobar derechos de terceros (marcas, privacidad); el vídeo está incluido en la misma licencia — [Pixabay License Summary](https://pixabay.com/service/license-summary/)
- Coverr: gratis para proyectos comerciales; se puede usar en vídeos de YouTube; **no se pueden reclamar los clips mediante Content ID**; sin atribución obligatoria en descargas; prohibido revender/subir a otras webs de stock, registrar el contenido como propio, logos y marcas no licenciados, entrenar IA; en la API no se permite la descarga masiva y hay que llamar al endpoint de seguimiento; la API gratuita (Demo) exige atribución — [Coverr License](https://coverr.co/license)
- Mixkit tiene una licencia específica por tipo de recurso; para vídeo distingue «Free License» y «Restricted License» — [Mixkit License](https://mixkit.co/license/)
- Videvo: tres etiquetas — «Editorial Use Only» (sin uso comercial), «Videvo Attribution License» (gratis con crédito al autor) y «Royalty-Free» (sin crédito) — [Videvo Help: License Types](https://help.videvo.net/article/27-license-types-and-usage); [Videvo Attribution License](https://help.videvo.net/article/28-videvo-attribution-license); hay contradicción sobre la redistribución del clip original entre el centro de ayuda y el blog — [Videvo Royalty-Free](https://help.videvo.net/article/29-royalty-free-license); [Videvo blog](https://www.videvo.net/blog/?p=314)

### Inferences
- Para un canal monetizado, el riesgo real con stock gratuito es el **Content ID falso**: otros suben el mismo clip a distribuidoras y reclaman. Guardar la página de licencia y la URL del clip para disputar.
- «Editorial Use Only» en un vídeo monetizado es zona gris (YouTube monetizado = uso comercial según muchas interpretaciones); evitarlo.
- La cantidad de stock gratuito de **escalada técnica de calidad** suele ser limitada (mucho «senderista en cresta al atardecer»); útil para planos recurso de paisaje, menos para técnica o competición.

### Gaps
- No verifiqué el texto concreto de la Mixkit Free License para vídeo, ni las licencias de Vecteezy y Unsplash (Unsplash solo fotos; según conocimiento previo, licencia propia que prohíbe compilar para un servicio competidor).
- No hice un recuento de clips de escalada/alpinismo por sitio.

---

## 5. Vídeos Creative Commons en YouTube y Vimeo

### Takeaway
Los vídeos CC BY de YouTube/Vimeo son una fuente real de metraje de escalada de calidad profesional; la vía más práctica es buscarlos ya importados en Commons (filetype:video), donde la licencia y el autor quedan documentados.

### Cited Findings
- Ejemplo: vídeo de Petzl-sport en Vimeo (vimeo.com/48791021), CC BY 3.0, importado a Commons — [Commons](https://commons.wikimedia.org/wiki/File:Chris_Sharma_-_BACK_in_C%C3%A9%C3%BCse_-_Sport_climbing_and_bolting_in_France.webm)
- Otros vídeos de escalada importados a Commons: «Flatanger - Daniel Woods and Dave Graham’s Return to sport climbing in Norway», «Romain Desgranges - Sport climbing career tribute», «Speed Climbing - Sam Watson vs Julian David» — [búsqueda en Commons](https://commons.wikimedia.org/w/index.php?search=filetype%3Avideo+climbing&ns6=1)

### Inferences
- En YouTube: Buscar → Filtros → Características → «Creative Commons». En Vimeo: la búsqueda permite filtrar por licencia CC. Comprobar que el subidor es el titular (hay resubidas con CC falso) y guardar captura de la licencia con fecha.
- El CC BY de YouTube es CC BY 3.0: obliga a dar crédito (autor + título + enlace + licencia) en la descripción y, idealmente, en pantalla.
- Los vídeos de deportistas profesionales pueden incluir música con licencia propia: silenciar el audio original y usar solo la imagen.

### Gaps
- No verifiqué una lista de canales de YouTube con CC BY sobre escalada ni la autenticidad de las licencias de los demás vídeos citados (solo del de Petzl).

---

## 6. Stock barato de pago

### Takeaway
Rango aproximado 2026: Storyblocks ~30 USD/mes (plan ilimitado, pago anual) con lista blanca de 2 canales de YouTube; Envato Elements ~39 USD/mes (cifras contradictorias); Artgrid ahora integrado en Artlist (~40 USD/mes en el plan Max); Pond5 con suscripciones desde ~25 USD/mes. Las cifras proceden en buena parte de agregadores; confirmar en las páginas oficiales.

### Cited Findings
- Storyblocks: Unlimited All Access a 30 USD/mes con facturación anual (página oficial) — [Storyblocks Pricing](https://www.storyblocks.com/pricing); un rastreador de 2026 lista Essentials 21 USD/mes, Unlimited All Access 30 USD/mes, Small Business 40 USD/mes y Business sin precio público — [PricingSaaS](https://pricingsaas.com/companies/storyblocks); Storyblocks afirma que sus planes permiten añadir hasta dos canales de YouTube a una lista blanca para evitar avisos de copyright — [Storyblocks](https://www.storyblocks.com/pricing?site=video)
- Envato Elements: cambio de planes el 25-2-2026 (los superiores añaden IA); una reseña de septiembre de 2026 da 39 USD/mes para el plan Core; páginas antiguas dan 16,50 USD — [frontdeskreview](https://frontdeskreview.com/software/stock-media/envato-elements/); [Envato Author Help](https://help.author.envato.com/hc/en-us/articles/54407097667993-Envato-Elements-subscription-pricing-tiers-and-author-revenue-share)
- Artgrid: integrado en Artlist Max, 39,99 USD/mes con pago anual (fuente secundaria) — [freevisuals.net](https://www.freevisuals.net/post/envato-elements-vs-shutterstock-vs-artlist-2026-which-creative-subscription-is-actually-worth-it)
- Pond5: desde 25 USD/mes (música), 50 % de descuento anual (fuente secundaria, junio 2026) — [frontdeskreview](https://frontdeskreview.com/software/stock-media/pond5/)

### Inferences
- Para un canal con muchos vídeos largos, una suscripción tipo Storyblocks o Envato (~30-40 USD/mes) resuelve los planos recurso; Artlist/Artgrid tiene metraje más «cinematográfico» de outdoor. Comprobar si la licencia sobrevive a la cancelación (Envato: los proyectos publicados durante la suscripción siguen cubiertos, según su modelo; no verificado aquí).
- Pond5 por clip es útil para planos históricos concretos (Everest 1953, etc.), pero caro.

### Gaps
- Precios en EUR para España no verificados; precio por clip de Pond5 no encontrado; cobertura concreta de escalada/alpinismo de cada catálogo no medida.

---

## 7. Mapas, 3D y datos como imagen «real»

### Takeaway
**Google Earth Studio no es una opción segura para un canal monetizado**: Google dice que no ofrece licencia para usos comerciales de las imágenes de Google Earth; además exige atribución en pantalla durante toda la secuencia. La alternativa limpia es PNOA/MDT del IGN (CC BY 4.0), Copernicus Sentinel/DEM y OpenStreetMap renderizados con herramientas propias.

### Cited Findings
- Google Earth Studio FAQ: «We currently do not offer a license to use Google Earth imagery for commercial applications»; uso con atribución para investigación, educación, cine y sin ánimo de lucro; hay que mostrar «Google Earth» y los proveedores de imagen en pantalla durante todo el contenido; requiere cuenta de Google, Chrome y solicitar acceso — [Google Earth Studio FAQ](https://www.google.com/earth/studio/faq/)
- IGN/PNOA bajo CC BY 4.0 con atribución «scne.es» — [IGN condiciones](https://www.ign.es/resources/licencia/Condiciones_licenciaUso_IGN.pdf)
- En Commons ya circulan renders 3D de terreno con rutas (PeakNav: «Mount Everest orbit with the South Col route and path names») — [búsqueda en Commons](https://commons.wikimedia.org/w/index.php?search=filetype%3Avideo+Everest&ns6=1)

### Inferences
- En la práctica muchos youtubers usan Google Earth Studio en vídeos monetizados con atribución y Google rara vez actúa, pero según la FAQ el uso comercial no está licenciado: riesgo jurídico bajo-medio, no nulo. Para un canal de marca (cadena de rocódromos) es más prudente evitarlo.
- Flujo recomendado: MDT 5 m/2 m del IGN + ortofoto PNOA (España) o Copernicus DEM GLO-30 + Sentinel-2 (Himalaya, Alpes) → Blender (plugin BlenderGIS) o CesiumJS → captura de vuelo → ffmpeg. Coste: 0 € salvo tiempo de cómputo. Rutas desde OSM (ODbL: atribución «© OpenStreetMap contributors»).

### Gaps
- No verifiqué los términos de Cesium ion (capas de Bing/Google 3D Tiles con sus propias restricciones), ni la licencia exacta de Copernicus DEM, ni la de OSM en esta sesión.

---

## 8. Material propio de la cadena de rocódromos

### Takeaway
Es la fuente más diferenciadora y sin riesgo de reclamaciones: con móvil/GoPro y un pequeño dron se puede grabar metraje único (rutas, entrenamiento, equipamiento, salidas a roca) que ningún stock tiene.

### Cited Findings
- En Commons ya hay vídeos de rocódromo subidos por particulares (p. ej. «Indoor top rope climbing UIAA 5 Neoliet Essen», «Indoor climbing Chiba-Japan 2025 11 16»), lo que muestra que ese tipo de plano es fácil de producir con medios modestos — [búsqueda en Commons](https://commons.wikimedia.org/w/index.php?search=filetype%3Avideo+climbing&ns6=1)

### Inferences
- Lista de planos baratos: macro de presas y magnesio, pies en regletas, cámara cenital de bloque, timelapse de montaje de vías (equipadores), entrenamiento en tabla multipresa, cuerda y nudos, frenos y aseguradores, cámara lenta de dinámicos (120-240 fps del móvil), planos de clientes con **autorización de imagen firmada** (RGPD, y especialmente menores), salidas a escuelas cercanas.
- Dron: en España se necesita registro de operador en AESA y respetar zonas restringidas, parques nacionales y espacios naturales protegidos (p. ej. Picos de Europa) — regulación no verificada en esta sesión; consultar AESA/ENAIRE Drones antes de volar.
- Evitar logotipos de marcas de presas o ropa en primer plano si se quiere evitar parecer publicidad encubierta; en vídeos propios no hay problema de derechos, pero sí de publicidad.

### Gaps
- No investigué la normativa concreta de drones de AESA ni de los parques nacionales en esta sesión.
