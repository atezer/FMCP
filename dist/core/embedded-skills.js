/**
 * Otomatik uretilmis gomulu skill ozeti (Claude Desktop icin).
 *
 * Uretici: scripts/generate-embedded-skills.mjs
 * Kaynak: skills/fmcp-intent-router/SKILL.md, skills/fmcp-screen-orchestrator/SKILL.md, skills/figma-canvas-ops/SKILL.md, skills/fmcp-screen-recipes/SKILL.md, skills/fmcp-project-rules/SKILL.md
 *
 * ELLE DUZENLEME. `npm run generate:embedded-skills` ile yeniden uret.
 * prepublishOnly kancasinda yeniden uretilir.
 */
export const EMBEDDED_SKILL_NAMES = [
    "fmcp-intent-router",
    "fmcp-screen-orchestrator",
    "figma-canvas-ops",
    "fmcp-screen-recipes",
    "fmcp-project-rules",
];
export const EMBEDDED_SKILLS_SUMMARY = `### fmcp-intent-router
Her F-MCP talebinin giriş kapısı. Yıkıcı işlem ve yeni ekran kurmadan önce özet onayı alınmadan yazma aracı (\`figma_execute\`, \`figma_create_frame\`, \`figma_clone_screen_to_device\`) çalıştırma.

- Sıra: \`figma_get_status\` → DS kimliği (kayıt \`active-ds.md\`/\`registry.local.md\`; yoksa canlı keşif) → niyet → eksik girdiler → (yazma ya da yeni ekransa) özet + onay → hedef skill.
- DS: önce kayıt, yoksa canlı keşif (\`figma_get_design_system_summary\` dahil, fmcp-screen-orchestrator zinciri); hepsi boş dönerse BİR kez "Hangi DS?" diye sor. İstenen kütüphane kayıttakinden farklıysa hangisi diye sor.
- Niyet: yeni ekran ya da alternatif → generate-figma-screen; mevcut ekranı DS'ye hizala → apply-figma-design-system; denetim → audit-figma-design-system; kütüphane ya da token üret → generate-figma-library; Figma'dan kod → implement-design. Görsel ya da benchmark bağlantısı → önce inspiration-intake (yalnız yapı). Birden çok eşleşmede seçenekli tek soru sor.
- Yaklaşım: "alternatif", "varyasyon", "yeniden tasarla" → build-from-scratch; klonlama önerme, benchmarkın hatalarını kopyalar. Yalnız "klonla", "aynı ekranı başka cihaza" → clone-to-device. Referans varsa yaklaşımı sorma.
- Eksik girdileri ve özeti TEK soruda topla (en çok 4 madde, varsayılanlarıyla). Prompt'ta verileni sorma. "Devam", "tamam" sonrası soru sorma. "Sen seç" → makul varsayılan.
- Onay: salt-okuma işte (denetim) yok; yalnız yıkıcı işlem ve yeni ekran kurmadan önce tek seferlik özet (skill, cihaz, DS, referans, yaklaşım, çıktı); net istekte özet kısa, sonra uygula.
- Benchmark: PAGE ise aday çerçeveleri listele; FRAME 25+ çocukluysa dur, küçük kardeş öner; INSTANCE ya da COMPONENT benchmark olamaz.
- Hata: aynı araç ve parametreyle tekrar deneme; bir kez farklı parametreyle dene, ikinci hatada dur ve sor. Başarısız yazmadan kalan yarım düğümleri listele, onaysız silme.

Tam metin: figma_get_status({includeGuide:"fmcp-intent-router"})

### fmcp-screen-orchestrator
Akış: DS kimliği → canlı keşif → Fast Path ya da tam akış → kurulum → doğrulama.

- DS kimliği: kayıt (\`active-ds.md\`/\`registry.local.md\`) varsa tek kaynak. Yoksa sormadan keşfet: \`figma_list_connected_files\` → \`figma_get_library_variables\` → \`figma_search_assets\` (currentPageOnly=false) → \`figma_get_design_system_summary\`. Hepsi boşsa BİR kez "Hangi DS?" diye sor, kaydet. Kayıt doluyken URL ya da fileKey sorma.
- Bileşen keşfi: \`figma_enumerate_published_components(libraryFileKey, filter)\`; büyük kütüphanede ad filtresi zorunlu ("button", "input"). Kütüphane dosyası açıksa \`figma_enumerate_library_components\`. REST token yoksa \`figma_set_rest_token\` öner.
- Sorma, uygula ve özette bildir: iOS ya da mobil → iPhone 17; Android → Android Compact; tablet → iPad Pro 11; tema yoksa tek Light çerçeve (Dark'ı Figma mod önizler, istenmedikçe kopya üretme).
- Onay yalnız: yıkıcı işlem, yeni ekran kurmadan önce tek seferlik özet, 3. doğrulama hatasından sonra yeniden kurma. İstenen kütüphane kayıttakinden farklıysa hangisi diye sor.
- Fast Path: tek ekran + standart tip (login, payment, profile, list, detail, form, onboarding, dashboard, settings) + DS aktif + platform belli + prototip yok → fmcp-screen-recipes; değilse generate-figma-screen.
- Yedek sırası: DS instance → yakın varyant → token'a bağlı primitive (meşru) → ham şekil = ihlal, dur.
- Birden çok kütüphaneden bileşen kullanacaksan hepsinin Assets'te etkin olduğunu onaylat. "Could not find a published component" → \`sourceLibrary\`'yi etkinleştirmesini iste, başka yerde arama.
- Görselden yalnız yapı al; renk, font, ölçü DS'ten.
- \`Figma:*\` önekli resmi MCP araçlarını çağırma.
- Bitiş: \`figma_scan_ds_compliance\` (eşik 85) ve \`figma_validate_screen(nodeId, minScore=80)\`; altındaysa düzelt, 3 başarısızlıkta yeniden kurma onayı al. Türkçe, metrikli rapor.

Tam metin: figma_get_status({includeGuide:"fmcp-screen-orchestrator"})

### figma-canvas-ops
\`figma_execute\` kodu yazarken:

- Düz JS, top-level \`await\`; async sarma. Veriyi \`return\` ile dön; \`closePlugin\`, \`notify\`, \`console.log\` işe yaramaz. \`import\` kelimesini ad yapma; \`\\"\` yerine düz tırnak.
- Yalnız async API: \`getNodeByIdAsync\`, \`getMainComponentAsync\`, \`importComponentByKeyAsync\`, \`importStyleByKeyAsync\`, \`importVariableByKeyAsync\`, \`setTextStyleIdAsync\`, \`setEffectStyleIdAsync\`, \`loadFontAsync\`. Her Promise'i bekle.
- \`findAll\` öncesi \`currentPage.loadAsync()\` (tüm belge: \`loadAllPagesAsync\`). Sayfa her çağrıda sıfırlanır; \`await figma.setCurrentPageAsync(page)\`.
- Çağrı başına en çok 15 atomik işlem; fazlasını böl. Oluşan düğüm kimliklerini return et.
- Zaman aşımı (okuma 15000, yazma 30000 ms; \`errorCategory\` TIMEOUT ya da STATE_UNKNOWN) iptal etmez: tekrar çalıştırmadan önce düğümleri okuyup doğrula.
- \`kind\` COMPONENT_SET ise \`importComponentSetByKeyAsync\` + \`defaultVariant.createInstance()\` + \`setProperties\`; COMPONENT ise \`importComponentByKeyAsync\`. Yanlışı "Could not find a published component" verir.
- Metin: \`importStyleByKeyAsync\` (try-catch) → \`loadFontAsync(style.fontName)\` → \`setTextStyleIdAsync(style.id)\`. Aile DS stilinden, "Inter" son çare; \`fontSize\`'a elle değer atama. Stilsiz metinde ağırlığı \`listAvailableFontsAsync\` ile denetle.
- Renk: \`fills = [figma.variables.setBoundVariableForPaint(paint, "color", v)]\`; boşluk ve köşe: \`setBoundVariable("paddingLeft", v)\`. fills salt okunur: kopyala, ata. Renk 0–1. Alias zincirini kendin çözme (\`valuesByMode\` okuma); bağla.
- \`setExplicitVariableModeForCollection\` koleksiyon NESNESİ ister (string kimlik olmaz): değişkeni import et, \`getVariableCollectionByIdAsync\` ile al.
- Önce \`appendChild\`, sonra \`layoutSizingHorizontal = "FILL"\` ya da \`layoutPositioning\`. Yeni düğümü (0,0)'dan uzağa koy.
- Hatada dur, oku, düzelt. Yazmadan sonra \`figma_capture_screenshot\`. \`figma_instantiate_component\` zaman aşarsa execute içinde import + createInstance.

Tam metin: figma_get_status({includeGuide:"figma-canvas-ops"})

### fmcp-screen-recipes
Yalnız Fast Path koşulları sağlanınca. Beş mega-adım, her birinden sonra tek satır Türkçe ara rapor:

- M1 keşif (tek execute): koleksiyon ve modlar, kritik boşluk token'ları, metin stili rol haritası.
- M2 iskelet (tek execute): cihaz boyutunda VERTICAL ana çerçeve (padding ve gap 0, arka plan bağlı), Light ve platform boyut modu, içinde FILL "Content Body" (padding ve gap token'lı). Gezinme çubukları ana çerçeveye, gerisi Content Body'ye.
- M3: execute başına 3–4 bileşen, her birinden sonra \`figma_scan_ds_compliance\`.
- M4 Dark yalnız istendiyse: klonla, renk koleksiyonuna Dark modu ver.
- M5: \`figma_scan_ds_compliance\` + \`figma_validate_screen(minScore=80)\`; iki skor ve kapsama yüzdelerini raporla.
- Rol haritası: TEXT düğümlerinin \`textStyleId\`'si → \`getStyleByIdAsync\` → rol (display, title, body, caption, button) + font ailesi. Sayfa boşsa geçici bir DS instance koy, sonra sil. Sonra \`setTextStyleIdAsync(roleMap[rol].id)\`.
- \`setProperties\` ile yalnız tarifte istenenler; gerisi varsayılan. Token adını \`endsWith("/" + sonek)\` ile eşle.
- Bileşen yoksa: canlı listeleme → \`figma_rest_api\` → token'a bağlı primitive → dur, söyle.
- Referanstan yalnız metin ve adet al.

Tam metin: figma_get_status({includeGuide:"fmcp-screen-recipes"})

### fmcp-project-rules
- Tasarım değerini (renk, font, boyut, boşluk, köşe, gölge) çalışma anında DS'ten oku, bağlı kullan. Kütüphane token'ı için \`figma_get_library_variables\`; \`figma_get_variables\` ve \`figma_get_styles\` yalnız yerel değer verir. Bulamazsan sor.
- Soru ve seçenek metninde ham hex ya da px yazma: token adı ya da cihaz preset adı kullan.
- Birden çok dosya bağlıyken her yazma çağrısına \`fileKey\` ya da \`figmaUrl\` ver. \`TARGET_REQUIRED\` gelirse listeden doğru dosyayı seç, belirsizse sor; kütüphane dosyalarına yazma.
- \`.claude/libraries/\` varsa kayıtlı kütüphaneyi oku, fileKey'i oradan al.
- Türkçe karakterleri doğru yaz.

Tam metin: figma_get_status({includeGuide:"fmcp-project-rules"})`;
export const EMBEDDED_SKILLS_CHARS = 7907;
export const EMBEDDED_SKILLS_TOKEN_ESTIMATE = 1977;
//# sourceMappingURL=embedded-skills.js.map