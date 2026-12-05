# Emoji & Çıkartma Kopyalayıcı

Bir Discord sunucusundaki emojileri ve çıkartmaları görsel olarak seçip yapılandırarak başka bir sunucuya kopyalayan ve/veya bilgisayarına indiren yerel araç. Tarayıcı arayüzü ile çalışır, ayrıca tek dosyalık Windows `.exe` olarak da derlenebilir.

## Özellikler

- **Üç işlem modu:**
  - **Kopyala:** Seçili emoji ve çıkartmaları hedef sunucuya aktarır.
  - **İndir:** Seçilenleri ZIP arşivi olarak ve/veya yerel klasöre indirir (hedef sunucu gerekmez).
  - **İkisi Birden:** Tek seferde hem bilgisayara indirir hem hedef sunucuya aktarır.
- **Görsel seçici ve filtreleme:**
  - Statik/animasyonlu emoji ve PNG/APNG/GIF/Lottie çıkartma filtreleri, arama çubuğu
  - Tıkla / `Shift+Tıkla` ile aralık seçimi, tekil indirme ve toplu seçim düğmeleri
  - Hedef sunucuda halihazırda bulunan isimler için **Mevcut** etiketi ve canlı kota çubukları
- **Yapılandırma:**
  - Tekil isim, çıkartma etiketi (`tags`) ve açıklama düzenleme
  - Toplu **Önek (Prefix)** ve **Sonek (Suffix)** ekleme
  - Çakışma politikası: *Atla*, *Numara ekle (`_2`)*, *Üzerine yaz*, *Aynı isimle ekle*
  - İsteğe bağlı aktarım öncesi hedefteki emoji/çıkartmaları temizleme
  - İndirmede çözünürlük seçimi (`Orijinal`, `512`, `256`, `128`), `manifest.json` ve düz/ayrılmış klasör düzeni

## Kullanım

### Hazır exe (Windows)

[Releases](../../releases) sayfasından `EmojiKopyalayici.zip` dosyasını indir, zip'ten çıkar ve `EmojiKopyalayici.exe`'yi çalıştır. Tarayıcıda `http://127.0.0.1:4174` açılır.

### Kaynaktan

Node.js 22 veya üstü gerekir. Çalışma zamanında harici paket gerekmez.

```bash
node server.js
```

Tarayıcıda `http://127.0.0.1:4174` açılır.

### Tek dosya Windows `.exe` derleme

```bash
npm install
npm run build
```

Çıktı `dist/EmojiKopyalayici.exe` olur.

## Token

| Tür | Durum |
| --- | --- |
| **Bot tokeni (önerilir)** | Developer Portal'da bot oluştur, Bot sekmesinden token al. Botu ilgili sunuculara ekle; hedefte **Emojileri ve Çıkartmaları Yönet** (veya Yönetici) yetkisi olmalı. |
| **Hesap tokeni** | Çalışır ama Discord kurallarına aykırıdır. Hesap kısıtlanabilir. Riski kabul ediyorsan yedek bir hesapla kullan. |

Token yalnızca Discord API'sine gönderilir; diske yazılmaz. Arayüz yalnızca `127.0.0.1` üzerinde dinler.

## Sınırlar

- Discord emoji yüklemelerinde dosya boyutu 256 KB ile sınırlıdır; yüksek çözünürlüklü emojiler indirilirken tam boyutta saklanır, hedefe yüklenirken gerekirse otomatik küçültülür.
- Lottie (`.json`) çıkartmalar yerel olarak indirilebilir fakat Discord sunucularına API üzerinden yüklenemediği için aktarım sırasında atlanır.
- Emoji ve çıkartma sayısı hedef sunucunun boost seviyesindeki limitle sınırlıdır.

## Lisans

MIT
