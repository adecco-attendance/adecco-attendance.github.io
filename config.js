// =====================================================================
//  설정 파일 - Supabase 프로젝트 정보로 바꿔주세요.
//  Supabase 대시보드 > Project Settings > API 에서 확인할 수 있습니다.
//  (anon key는 공개되어도 괜찮은 키입니다. service_role 키는 절대 넣지 마세요!)
// =====================================================================
window.CONFIG = {
  // 2026-12-01 서울(ap-northeast-2) 프로젝트로 이전. 이전 뭄바이 프로젝트: tjdeajvepgpsceqzentc
  SUPABASE_URL: 'https://znoftvgrajzgmhugdwxl.supabase.co',
  SUPABASE_ANON_KEY: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Inpub2Z0dmdyYWp6Z21odWdkd3hsIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTYxMDE2MTMsImV4cCI6MjExMTY3NzYxM30.cqj5u4txmOzFFnhNYL0Z7L2XiSkVAmLvVVfJ_cL0OQY',

  // 직원 계정 이메일의 도메인. 로그인 시 아이디만 입력하면 뒤에 자동으로 붙습니다.
  // 예) 'mycompany.com' → 'hong' 입력 시 'hong@mycompany.com' 으로 로그인
  // 실제로 메일을 받을 수 있는 주소가 아니어도 됩니다.
  EMAIL_DOMAIN: 'adeccobs2.co.kr',

  COMPANY_NAME: '아데코코리아',

  // 카카오맵 JavaScript 키 (카카오 디벨로퍼스 앱 '아데코 근태', ID 1661120). 공개용 키이며 등록한 도메인에서만 동작합니다.
  // 비워 두면 점포 위치 찾기·지도가 OpenStreetMap으로 동작합니다.
  KAKAO_JS_KEY: 'aac7d2a81cb74399c190ad2edeaa33ab',
};
