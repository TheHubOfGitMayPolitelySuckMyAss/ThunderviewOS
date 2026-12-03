import PublicNav from "@/components/public-nav";
import LoginForm from "./login-form";

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ redirect?: string; notice?: string; email?: string }>;
}) {
  const { redirect, notice, email } = await searchParams;
  // Set by the proxy after it signs out someone whose email isn't on a
  // current membership (e.g. an old address removed from their record).
  const notMemberEmail = notice === "not_member" ? (email ?? "") : undefined;

  return (
    <div className="tv-surface min-h-screen">
      <PublicNav />
      <div className="flex items-center justify-center px-gutter-sm py-7" style={{ minHeight: "calc(100vh - var(--tv-nav-height))" }}>
        <LoginForm redirect={redirect} notMemberEmail={notMemberEmail} />
      </div>
    </div>
  );
}
