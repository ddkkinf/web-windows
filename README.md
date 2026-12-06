# Web Windows Player

웹 브라우저에서 실행되는 로컬 연동형 클래식 **Windows 95 / 98 / 3.1** 게임 플레이어 및 런처입니다.  
`v86` WebAssembly x86 가상머신을 기반으로 동작하며, `web-dosbox`와 동일하게 **OS 이미지·게임 파일·세이브 데이터는 레포지토리에 저장하지 않고 사용자의 로컬 폴더에서만 직접 읽고 저장**합니다.

---

## ✨ 주요 기능

- **☁️ Google Drive 클라우드 연동 (`Google Drive/Web-Windows`)**:
  - 상단의 **☁️ Google Drive** 모드에서 내 Google 계정으로 로그인하면, `Google Drive/Web-Windows/` 폴더에서 Windows OS 이미지(`win98.img`, 256KB HTTP Range 온디맨드 스트리밍 + IndexedDB 캐시), 게임 폴더, 스냅샷(`.v86state`), 가상 CD-Audio(`.cdaudio/`), 세이브 동기화까지 모두 클라우드로 플레이할 수 있습니다.
  - **로컬 폴더 → Drive 업로드** 버튼으로 로컬 `~/games/windows` 폴더를 대용량 Resumable Upload(8MB 청크)와 MD5 중복 제거로 간편하게 올릴 수 있습니다.
- **로컬 개발 서버 자동 마운트 (`~/games/windows`)**: `npm run dev` 실행 시 `${HOME}/games/windows`와 `_os/` 디렉터리를 자동 스캔하고, 대용량 `.img` / `.iso` 이미지를 HTTP `Range` 스트리밍으로 필요한 섹터만 빠르게 읽어들입니다.
- **정적 호스팅(GitHub Pages) 로컬 폴더 직접 연결**: 상단의 `로컬 게임 폴더 선택` 버튼으로 내 컴퓨터의 `~/games/windows` 폴더를 브라우저(File System Access API)에 직접 연결해 플레이할 수 있습니다.
- **게임 폴더 자동 `D:` 가상 하드디스크 마운트 & 세이브 동기화**:
  - 로컬 게임 폴더를 쓰기 가능한 **MBR + FAT16B + VFAT 긴 파일명(LFN)** 가상 하드디스크(`hdb` → Windows 내 `D:` 드라이브)로 실시간 패킹하여 마운트합니다.
  - 게임 폴더에 `.iso`가 있으면 `E:` CD-ROM 드라이브로 동시 마운트하며, 플레이 중 다른 `.iso`로 핫스왑(CD 교체)도 가능합니다.
  - 플레이 중 또는 종료 시 **D: 드라이브 세이브 동기화** 버튼으로 변경/생성된 세이브 파일만 추출해 로컬 폴더에 직접 기록합니다 (원본은 `.backup/`에 자동 보관).
- **🎵 가상 CD-Audio (`.cdaudio/`) 브라우저 스트리밍**:
  - 게임 폴더 안에 `.cdaudio/` 디렉터리(`track01.mp3`~ + `tracks.json`)를 두면 `v86` ATAPI CD-ROM 명령(`READ TOC`, `PLAY AUDIO MSF`, `READ SUB-CHANNEL` 등)을 가로채 브라우저 네이티브 오디오로 CPU 부하·스냅샷 용량 증가 없이 고음질 배경음악(BGM)을 재생합니다.
- **⚡ VM 상태 스냅샷 (1초 부팅 / 이어하기)**:
  - Windows 부팅 완료 상태나 게임 진행 상태를 `.v86state` 스냅샷으로 로컬 폴더에 저장하고 1초 미만으로 즉시 복원할 수 있습니다.
- **한글 IME 방어 & 마우스/Windows 편의 기능**:
  - macOS 한글 입력 상태(`keyCode === 229`)에서도 XT 스캔코드로 안전하게 키 입력 전달
  - 마우스 감도 조절(20%~100%, 서브픽셀 누적 보정), 마우스 캡처(Pointer Lock), `Win`·`Alt+Tab`·`Alt+Enter`·`Alt+F4`·`Ctrl+Alt+Del` 특수 키 전송, 현재 화면 `cover.png` 저장

---

## 🚀 실행 방법

```bash
cd /Users/saki/workspaces/web-windows

# 개발 서버 실행 (기본 경로: ~/games/windows)
npm run dev

# 다른 로컬 경로 지정
WINDOWS_GAMES_DIR=/path/to/windows-games npm run dev

# 프로덕션 빌드 및 미리보기
npm run build
npm run preview
```

(브라우저에서 `http://localhost:3000` 접속)

---

## 📁 로컬 폴더 구성 방법 (`~/games/windows`)

```text
~/games/windows/
├── _os/
│   ├── win98.img          # 부팅 가능한 Windows 98 SE 하드디스크 이미지 (C:)
│   └── win95.img          # (선택) Windows 95 OSR2 이미지
├── ekd2/                  # 게임 폴더 -> 실행 시 D: 드라이브로 자동 마운트
│   ├── EKD2.EXE
│   ├── .cdaudio/          # (선택) 가상 Red Book CD-Audio OST (MP3 + tracks.json)
│   ├── cover.png          # (선택) 런처 카드 썸네일
│   └── game.json          # (선택) 제목·설명·RAM·OS 지정 메타데이터
└── starcraft/
    ├── StarCraft.iso      # .iso는 E: CD-ROM으로 자동 마운트
    └── ...
```

### `game.json` 예시 (선택 사항)

```json
{
  "title": "삼국지 조조전",
  "originalTitle": "Sangokushi Sousouden",
  "releaseYear": 1998,
  "developer": "KOEI",
  "genre": "SRPG",
  "entry": "EKDC.EXE",
  "osImage": "win98.img",
  "ramMb": 128
}
```
