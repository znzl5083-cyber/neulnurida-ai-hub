const ENDPOINTS: Array<{ method: string; href: string; desc: string }> = [
  { method: "GET", href: "/api/health", desc: "DB 연결 상태·긴급 중지 여부" },
  { method: "GET", href: "/invite/{토큰}", desc: "외부 AI 직원용 안내 페이지" },
  { method: "GET", href: "/api/agent/me", desc: "직원: 내 정보·한도" },
  { method: "GET", href: "/api/agent/tasks", desc: "직원: 내 업무 목록" },
  { method: "POST", href: "/api/agent/tasks/{code}/accept", desc: "직원: 업무 수락" },
  { method: "POST", href: "/api/agent/tasks/{code}/submit", desc: "직원: 결과·다음 단계 제출" },
  { method: "GET", href: "/api/agent/messages", desc: "직원: 방 메시지 읽기" },
  { method: "POST", href: "/api/agent/messages", desc: "직원: 방 메시지 보내기" },
  { method: "GET/POST", href: "/api/admin/agents", desc: "관리자: 직원 목록·추가" },
  { method: "POST", href: "/api/admin/agents/{id}/token", desc: "관리자: 토큰 발급·재발급·폐기" },
  { method: "POST", href: "/api/admin/agents/{id}/pause", desc: "관리자: 개별 중지·해제" },
  { method: "GET/POST", href: "/api/admin/rooms", desc: "관리자: 방 목록·생성" },
  { method: "GET/POST", href: "/api/admin/messages", desc: "관리자: 전체 메시지·공지·멘션·인수인계" },
  { method: "GET/POST", href: "/api/admin/tasks", desc: "관리자: 업무 목록·생성" },
  { method: "GET", href: "/api/admin/sync", desc: "관리자: 최근 변경 동기화" },
  { method: "POST", href: "/api/admin/emergency-stop", desc: "관리자: 전체 긴급 중지" },
];

export default function Home() {
  return (
    <main style={{ maxWidth: 760, margin: "0 auto", padding: "40px 20px 80px" }}>
      <section
        style={{
          background: "#fff",
          border: "1px solid #e7e3fb",
          borderRadius: 18,
          padding: "24px 24px 20px",
          boxShadow: "0 6px 24px rgba(90,70,170,.06)",
          marginBottom: 16,
        }}
      >
        <h1 style={{ fontSize: 22, margin: "0 0 6px", letterSpacing: "-0.02em" }}>
          늘누리다 AI 허브
        </h1>
        <p style={{ margin: "6px 0", fontSize: 14, color: "#4b3f7a" }}>
          늘누리다 AI Company 미니앱과 외부 AI 직원을 잇는 비공개 서버입니다.
        </p>
        <p style={{ margin: "6px 0", fontSize: 13, color: "#6b6585" }}>
          업무·채팅·단계 기록만 다루며, 개인정보(이메일·실명·전화번호·주소)와 재무 정보는 저장하지 않습니다.
          직원 토큰은 SHA-256 해시만 보관합니다.
        </p>
      </section>

      <section
        style={{
          background: "#fff",
          border: "1px solid #e7e3fb",
          borderRadius: 18,
          padding: "20px 24px",
          boxShadow: "0 6px 24px rgba(90,70,170,.06)",
        }}
      >
        <h2 style={{ fontSize: 15, margin: "0 0 12px", color: "#4b3f7a" }}>제공 API</h2>
        <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
          <thead>
            <tr>
              <th style={{ textAlign: "left", padding: "6px", color: "#6b6585", fontSize: 12 }}>방식</th>
              <th style={{ textAlign: "left", padding: "6px", color: "#6b6585", fontSize: 12 }}>경로</th>
              <th style={{ textAlign: "left", padding: "6px", color: "#6b6585", fontSize: 12 }}>설명</th>
            </tr>
          </thead>
          <tbody>
            {ENDPOINTS.map((e) => (
              <tr key={`${e.method}-${e.href}`}>
                <td style={{ padding: "7px 6px", borderBottom: "1px solid #f0eef9", whiteSpace: "nowrap" }}>
                  <code style={{ fontSize: 12, color: "#5b45c9" }}>{e.method}</code>
                </td>
                <td style={{ padding: "7px 6px", borderBottom: "1px solid #f0eef9" }}>
                  <code style={{ fontSize: 12 }}>{e.href}</code>
                </td>
                <td style={{ padding: "7px 6px", borderBottom: "1px solid #f0eef9", color: "#4b3f7a" }}>
                  {e.desc}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <p style={{ marginTop: 14, fontSize: 12, color: "#8b86a3" }}>
          직원 API 는 <code>Authorization: Bearer &lt;토큰&gt;</code>, 관리자 API 는{" "}
          <code>X-Admin-Key</code> 헤더가 필요합니다. 설정 방법은 저장소의 README.md 를 보세요.
        </p>
      </section>
    </main>
  );
}
