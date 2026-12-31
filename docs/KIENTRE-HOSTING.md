# Kiến Trẻ Voice: chuẩn bị host API và MCP

Gateway ở `gateway/` bổ sung cho engine VieNeu được giữ nguyên từ upstream. Bản này phục vụ team nội bộ bằng Bearer token được cấp trước; chưa có OAuth hay giao diện quản trị trên Kiến Trẻ Tools. Không phải server ElevenLabs và không dùng được khóa/voice ID của ElevenLabs.

## Kiến trúc

```text
Claude Code / Codex -- Streamable HTTP /mcp --+
                                           +-- gateway -- VieNeu HTTP nội bộ
Kiến Trẻ Tools backend -- /api/v1/* ---------+       |
                                                audio volume
```

Hai đường vào dùng chung kiểm quyền, hàng đợi và lịch sử. Mỗi Bearer credential ánh xạ tới `subject` cố định ở server; client không được truyền tùy ý chủ sở hữu. Hai credential có cùng subject cùng nhìn thấy lịch sử, phù hợp cấp khóa cho backend và agent của cùng tài khoản. Không dùng một credential chung cho mọi người nếu cần tách dữ liệu.

## Chạy local

Cần Node.js 24 và Docker Compose v2 với Linux containers. Điểm bắt đầu để thử: host có ít nhất 2 vCPU, 4 GB RAM trống và 10 GB đĩa; đây là dự trù cho cấu hình Compose, chưa phải sizing nhiều người dùng đã đo. Docker hiện giới hạn engine 2 CPU/2 GB RAM, gateway 1 CPU/384 MB RAM. Không chạy nhầm file `docker-compose.yml` upstream ở root vì file đó công khai trực tiếp cổng engine.

```powershell
cd gateway
npm ci
npm test
npm run setup -- --local
cd ../deploy
docker compose up -d --build gateway
docker compose ps
```

Setup tạo `deploy/.env`, `deploy/secrets/engine-key`, `deploy/secrets/clients.json` bằng số ngẫu nhiên; không ghi đè file đang có, không in khóa. Xem credential của subject `operator` trong file secrets bằng editor riêng, không gửi file vào chat hay commit. Lần đầu engine tự tải model Q8, cần truy cập GHCR, Docker Hub và Hugging Face. Gateway chỉ bind `127.0.0.1:3000`; engine không publish cổng host.

Thư mục secrets dùng mode 0700 trên Linux. File secret bên trong dùng 0644 để process `node` không phải root trong container đọc được Docker Compose file secrets; mode của thư mục ngăn tài khoản host khác truy cập qua đường dẫn đó. Trên Windows phải quản lý ACL tương ứng. Chạy setup dưới đúng tài khoản triển khai và giữ repo trên ổ đĩa riêng được kiểm quyền.

`/healthz` chỉ kiểm gateway. `/readyz` có xác thực kiểm kết nối engine; health engine không bảo đảm model đang nằm trong RAM. Compose chỉ khởi gateway sau khi engine healthy. Không có tự động chuyển sang provider trả phí.

## Host với HTTPS

Trên máy chủ sạch, clone đúng nhánh triển khai rồi cài gateway và tạo config bằng domain thật:

```sh
git clone --branch feat/kientre-voice-service --single-branch https://github.com/neegandary/kien-tre-voice.git
cd kien-tre-voice
cd gateway
npm ci
npm run setup -- https://voice.your-domain.vn
cd ../deploy
docker compose --profile https config --quiet
docker compose --profile https up -d --build
docker compose ps
```

Nếu đã dùng `--local` để thử, sửa `deploy/.env`: `PUBLIC_BASE_URL=https://<domain>` và `VOICE_DOMAIN=<domain>`; không chạy setup để ghi đè credentials. Domain DNS A/AAAA phải trỏ đúng host, cổng TCP 80/443 phải tới Caddy; tránh AAAA trỏ sai. Caddy lấy/gia hạn chứng chỉ. Nếu dùng reverse proxy sẵn có, bỏ profile `https` và proxy tới `127.0.0.1:3000`, giữ nguyên Host và Authorization. Không forward tới cổng VieNeu. Gateway kiểm tra chính xác public Host và Origin; endpoint healthz là ngoại lệ không chứa dữ liệu riêng.

Chỉ triển khai một gateway replica với một volume audio. Hàng đợi là đơn tiến trình, tổng hợp tuần tự để giới hạn RAM/CPU. Không scale ngang hoặc dùng chung volume giữa nhiều process. Khởi tạo cùng tên container trong Compose chặn vô tình `--scale gateway=2`. Khi cần tải cao, chuyển sang DB/queue chung có claim/lease trước khi tăng replica.

## Kết nối agent

MCP dùng Streamable HTTP stateless tại `https://<domain>/mcp`. Nhập URL và header `Authorization: Bearer <token-của-tài-khoản>` trong cấu hình HTTP MCP của client. Chỉ dùng client hỗ trợ custom header hoặc bearer token cấu hình sẵn; đăng nhập OAuth tự động chưa được triển khai. Không nhúng token vào URL, Git hoặc kịch bản được chia sẻ.

Ví dụ cấu hình HTTP MCP cho Claude Code (thay placeholder trong file config riêng):

```json
{
  "mcpServers": {
    "kientre-voice": {
      "type": "http",
      "url": "https://voice.your-domain.vn/mcp",
      "headers": { "Authorization": "Bearer <private-token>" }
    }
  }
}
```

Ví dụ block MCP trong config TOML riêng của Codex:

```toml
[mcp_servers.kientre_voice]
url = "https://voice.your-domain.vn/mcp"
bearer_token_env_var = "KIENTRE_VOICE_TOKEN"
```

Đặt biến môi trường đó ở máy client trước khi mở Codex. Hình thức cấu hình phụ thuộc phiên bản client; smoke test bên dưới kiểm giao thức bằng MCP SDK, chưa thay cho nghiệm thu từng bản ứng dụng Claude/Codex.

Tools được cung cấp:

| Tool | Chức năng |
|---|---|
| `list_voices` | Lấy ID giọng từ engine |
| `generate_speech` | Nhận `text`, `voice`, `format`, `idempotency_key`, trả job ngay |
| `get_generation` | Nhận `job_id`, trả trạng thái và URL audio khi xong |
| `list_generations` | Lịch sử của chính tài khoản |

Yêu cầu agent dùng giọng có thật, giữ nguyên idempotency key khi gửi lại cùng yêu cầu, poll giãn cách và tải audio bằng header Bearer. Không nhúng audio/base64 lớn vào ngữ cảnh. Clone giọng, upload file tham chiếu và xóa giọng chưa mở qua gateway.

## API cho Kiến Trẻ Tools

Tất cả endpoint sau cần Bearer token, cùng credential như MCP:

| Method/path | Hành vi |
|---|---|
| `GET /api/v1/voices` | Danh sách từ VieNeu |
| `POST /api/v1/jobs` | HTTP 202, tạo job hoặc trả job cũ theo idempotency key |
| `GET /api/v1/jobs` | Lịch sử theo subject |
| `GET /api/v1/jobs/{id}` | Trạng thái `queued/running/completed/failed` |
| `GET /api/v1/jobs/{id}/audio` | Tải WAV/MP3, luôn kiểm chủ sở hữu |
| `DELETE /api/v1/jobs/{id}` | Xóa job đã kết thúc và audio; không xóa job đang chạy |

Ví dụ body tạo job:

```json
{
  "text": "Xin chào Kiến Trẻ.",
  "voice": "hai_dang",
  "format": "wav",
  "idempotency_key": "lesson_001_scene_001_v1"
}
```

`text` tối đa 5.000 ký tự; WAV hoặc MP3, MP3 cần FFmpeg trong engine image. Cùng key mà khác nội dung/giọng/định dạng trả 409. Key chỉ có hiệu lực trong lịch sử job chưa xóa; xóa job đồng nghĩa kết thúc bảo đảm dedup của key đó. HTTP 429 khi queue đầy, 507 khi chạm số job lưu trữ. Không nhận URL upstream, đường dẫn file, callback URL hoặc subject từ request.

Để nối giao diện Tools, backend Tools lấy subject từ tài khoản đã đăng nhập và dùng credential tương ứng ở phía server. Backend proxy tải audio sau khi kiểm quyền; không đưa khóa engine hay khóa dùng chung vào trình duyệt. Cấp một key riêng cho từng account bằng setup, hoặc bổ sung cơ chế token exchange được xác thực sau này. Gateway chưa tự biết session/cookie của Tools. Repo Tools chưa bị thay đổi trong đợt này.

## Khóa, giới hạn và dữ liệu

```sh
cd gateway
npm run setup -- --add-user teacher_001
cd ../deploy
docker compose up -d --force-recreate gateway
```

Thêm/xóa/đổi token trong file clients cần recreate gateway để áp dụng; token không được reload động. Đổi engine key phải recreate cả engine và gateway. Credential bị thu hồi sẽ chặn request mới; job đã được chấp nhận vẫn có thể chạy xong. Không có admin token đọc toàn bộ tài khoản qua HTTP.

Giới hạn mặc định: 20 job chờ/đang chạy toàn dịch vụ, tối đa 3 job đang chờ/chạy mỗi subject, 500 job lưu trữ, 64 MiB/audio, engine timeout 180 giây. Worst case 500 audio có thể chiếm khoảng 32 GiB; chủ động giảm `MAX_JOBS` theo dung lượng host và đặt cảnh báo đĩa. Metadata có lời đọc gốc, cần bảo vệ/backup như dữ liệu người dùng. Lịch sử dừng ở giới hạn thay vì âm thầm xóa. Người dùng có thể DELETE job cũ.

Gateway giới hạn 120 request/phút mỗi subject và 300 request/phút mỗi địa chỉ kết nối. Sau reverse proxy, giới hạn thứ hai áp cho toàn proxy vì gateway không tin X-Forwarded-For. Đây là chủ đích cho pilot nhỏ, không phải sizing nhiều team. Chỉ tinh chỉnh sau khi kiểm tải thực tế.

Job được lưu trước khi trả 202. Sau restart, job queued tiếp tục; job running được đánh dấu failed với kết quả không xác định, không âm thầm gọi engine lại. Timeout không chứng minh engine đã ngừng xử lý; không tự retry job failed. Khi cần thử lại, kiểm lịch sử/engine và dùng key mới có chủ đích.

Backup: dừng gateway trước rồi backup volume audio, secrets và .env ở nơi mã hóa/kiểm quyền; model tải lại được. Tránh backup khi job đang ghi file. Không dùng `docker compose down -v` để nâng cấp vì xóa cả audio/model volumes. Khôi phục secrets cùng metadata để giữ đúng subject. Secret không được ghi trong log; không bật proxy access log có Authorization.

## Kiểm chứng trước khi đưa cho team

```sh
cd gateway
npm ci
npm test
npm audit --omit=dev
cd ../deploy
docker compose config --quiet
docker compose ps
```

Sau khi stack chạy, từ thư mục `gateway/`:

```sh
node scripts/smoke.mjs
node scripts/smoke.mjs mp3
```

Smoke đọc config local trong deploy, dùng MCP client thật để list voices, tạo WAV với nội dung thử cố định, đợi xong, tải và kiểm chữ ký WAV rồi xóa job thử. Không in credential. Trên host HTTPS, smoke dùng `PUBLIC_BASE_URL` từ deploy/.env. Nếu có file audio thật được tạo, đây là kiểm kỹ thuật đầu cuối, chưa đánh giá ngữ điệu/phát âm hay tải nhiều người.

Chưa có nghiệm thu HTTPS/domain thật, OAuth, giao diện Tools, GPU hosting, latency/SLA hoặc chất lượng tương đương ElevenLabs. Giữ nguyên LICENSE/ghi nhận tác giả upstream và kiểm giấy phép model/voice asset được chọn.

## Kết quả kiểm local ngày 2026-12-30

- `npm test`: 9/9 đạt, gồm MCP SDK client thật với engine giả, phân quyền qua REST/MCP, idempotency đồng thời, khôi phục sau ngắt, timeout, lỗi upstream, audio hỏng và config không an toàn.
- `npm audit --omit=dev`: 0 vulnerability tại thời điểm kiểm.
- Docker build gateway thành công; gateway chạy user `node`, filesystem chỉ đọc ngoài volume dữ liệu. Engine image `ghcr.io/vuisme/vieneu-tts-rust:0.2.8` tải Q8 và healthy với Bearer auth.
- Smoke với engine thật qua MCP: WAV 284.204 byte, MP3 70.317 byte; cả hai completed, tải không khóa bị 401, job thử được xóa sau kiểm.
- `docker compose --profile https config --quiet` và Caddy 2.11 `validate`: đạt. Không mở cổng HTTPS/domain thật trong lần kiểm này.
- Secret và node_modules được Git ignore. Mã gateway và cấu hình triển khai nằm trên nhánh `feat/kientre-voice-service`.
