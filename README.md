# 연소 탐구 보고서 (Netlify)

- `public/index.html` : 학생용 웹앱 화면
- `netlify/functions/reports.mjs` : 보고서 저장·불러오기·삭제 (Netlify Blobs)
- `netlify/functions/image.mjs` : 그래프 사진 보여 주기
- `netlify.toml`, `package.json` : Netlify 설정 (지우지 마세요)

삭제 비밀번호 기본값은 `reports.mjs` 안에 있습니다. Netlify 환경 변수 `DELETE_PASSWORD`를 만들면 그 값으로 바뀝니다.
수정할 때는 GitHub에서 파일을 바꾸면 Netlify가 자동으로 다시 배포합니다.
