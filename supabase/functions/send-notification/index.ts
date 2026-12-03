import { serve } from "https://deno.land/std@0.190.0/http/server.ts";
import { Resend } from "https://esm.sh/resend@2.0.0";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.89.0";
import { canManageAssignedSection, escapeNotificationHtml as escapeHtml } from "../_shared/security/authorization.ts";

const resend = new Resend(Deno.env.get("RESEND_API_KEY"));
const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

type NotificationType = "assignment_graded" | "new_assignment" | "submission_flagged" | "deadline_reminder";
type CallerRole = "admin" | "faculty";
interface NotificationRequest {
  type: NotificationType;
  data: { assignmentId?: string; submissionId?: string };
}
interface Assignment {
  id: string;
  title: string;
  deadline: string;
  year: number;
  branch: string;
  section: string;
  faculty_profile_id: string;
}
interface StudentRecipient {
  id: string;
  email: string;
  full_name: string;
  phone_number: string | null;
}

const respond = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { ...corsHeaders, "Content-Type": "application/json" },
});

const safeSubject = (value: string) => value.replace(/[\r\n]+/g, " ").slice(0, 180);
const isUuid = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);

const createAdminClient = () => {
  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !serviceKey) throw new Error("Notification service unavailable");
  return { client: createClient(supabaseUrl, serviceKey), serviceKey };
};

const mailFrame = (heading: string, content: string, accent = "#2563eb") => `
  <!doctype html><html><body style="margin:0;background:#f1f5f9;font-family:Arial,sans-serif;color:#172033">
    <main style="max-width:600px;margin:24px auto;background:#fff;border-radius:8px;overflow:hidden">
      <header style="background:${accent};color:#fff;padding:24px"><h1 style="margin:0;font-size:22px">${heading}</h1></header>
      <section style="padding:24px;line-height:1.55">${content}</section>
      <footer style="padding:16px 24px;color:#64748b;font-size:12px">Academic Hub notification</footer>
    </main>
  </body></html>`;

const formatDeadline = (value: string) => {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "Check the portal" : date.toLocaleString("en-IN", { timeZone: "Asia/Kolkata" });
};

const normalizePhone = (value: string) => {
  const cleaned = value.trim().replace(/[\s()-]/g, "");
  const international = cleaned.startsWith("+") ? cleaned : `+91${cleaned.replace(/^0+/, "")}`;
  return /^\+[1-9]\d{7,14}$/.test(international) ? international : null;
};

const sendSms = async (value: string, message: string) => {
  const sid = Deno.env.get("TWILIO_ACCOUNT_SID");
  const token = Deno.env.get("TWILIO_AUTH_TOKEN");
  const from = Deno.env.get("TWILIO_PHONE_NUMBER");
  const to = normalizePhone(value);
  if (!sid || !token || !from || !to) {
    if (value && !to) console.warn("Skipped an invalid notification destination");
    return false;
  }

  try {
    const response = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
      method: "POST",
      headers: {
        Authorization: `Basic ${btoa(`${sid}:${token}`)}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ To: to, From: from, Body: message }),
    });
    if (!response.ok) console.error("SMS delivery failed");
    return response.ok;
  } catch {
    console.error("SMS delivery failed");
    return false;
  }
};

const sendEmails = async (recipients: string[], subject: string, html: string) => {
  let delivered = 0;
  for (let index = 0; index < recipients.length; index += 50) {
    const result = await resend.emails.send({
      from: "AcademiGuard <onboarding@resend.dev>",
      to: recipients.slice(index, index + 50),
      subject: safeSubject(subject),
      html,
    });
    if (result.error) throw new Error("Email delivery failed");
    delivered += recipients.slice(index, index + 50).length;
  }
  return delivered;
};

const getAssignment = async (admin: ReturnType<typeof createClient>, assignmentId: string): Promise<Assignment | null> => {
  const { data, error } = await admin.from("assignments")
    .select("id, title, deadline, year, branch, section, faculty_profile_id")
    .eq("id", assignmentId)
    .maybeSingle();
  if (error) throw new Error("Assignment lookup failed");
  return data as Assignment | null;
};

const canManageAssignment = async (
  admin: ReturnType<typeof createClient>,
  assignment: Assignment,
  role: CallerRole,
  facultyProfileId: string | null,
) => {
  if (role === "admin") return true;
  if (role !== "faculty" || !facultyProfileId || assignment.faculty_profile_id !== facultyProfileId) return false;
  const { data, error } = await admin.from("faculty_sections")
    .select("id")
    .eq("faculty_profile_id", facultyProfileId)
    .eq("year", assignment.year)
    .eq("branch", assignment.branch)
    .eq("section", assignment.section)
    .maybeSingle();
  if (error) throw new Error("Section authorization failed");
  return canManageAssignedSection({
    role,
    callerProfileId: facultyProfileId,
    assignmentFacultyProfileId: assignment.faculty_profile_id,
    hasActiveSectionMapping: Boolean(data),
  });
};

const getStudents = async (admin: ReturnType<typeof createClient>, assignment: Assignment): Promise<StudentRecipient[]> => {
  const { data: details, error: detailsError } = await admin.from("student_details")
    .select("profile_id, phone_number")
    .eq("year", assignment.year)
    .eq("branch", assignment.branch)
    .eq("section", assignment.section);
  if (detailsError) throw new Error("Student lookup failed");
  const detailRows = details ?? [];
  if (detailRows.length === 0) return [];

  const detailByProfile = new Map<string, string | null>(detailRows.map((row) => [row.profile_id, row.phone_number]));
  const { data: profiles, error: profileError } = await admin.from("profiles")
    .select("id, email, full_name, phone_number")
    .eq("role", "student")
    .in("id", [...detailByProfile.keys()]);
  if (profileError) throw new Error("Student lookup failed");
  return (profiles ?? []).filter((profile) => Boolean(profile.email)).map((profile) => ({
    ...profile,
    phone_number: detailByProfile.get(profile.id) || profile.phone_number,
  })) as StudentRecipient[];
};

const handler = async (req: Request): Promise<Response> => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
  if (req.method !== "POST") return respond({ error: "Method not allowed" }, 405);

  try {
    const { client: admin, serviceKey } = createAdminClient();
    const token = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
    if (!token) return respond({ error: "Unauthorized" }, 401);
    const isServiceCall = token === serviceKey;
    let callerRole: CallerRole | null = null;
    let callerProfileId: string | null = null;

    if (!isServiceCall) {
      const { data: authData, error: authError } = await admin.auth.getUser(token);
      if (authError || !authData.user) return respond({ error: "Unauthorized" }, 401);

      const { data: roleRows, error: roleError } = await admin.from("user_roles")
        .select("role")
        .eq("user_id", authData.user.id)
        .in("role", ["admin", "faculty"]);
      if (roleError) return respond({ error: "Forbidden" }, 403);
      const roles = (roleRows ?? []).map((row) => row.role as CallerRole);
      callerRole = roles.includes("admin") ? "admin" : roles.includes("faculty") ? "faculty" : null;
      if (!callerRole) return respond({ error: "Forbidden" }, 403);

      const { data: profile, error: profileError } = await admin.from("profiles")
        .select("id")
        .eq("user_id", authData.user.id)
        .maybeSingle();
      if (profileError || !profile) return respond({ error: "Forbidden" }, 403);
      callerProfileId = profile.id;
    }

    let requestBody: NotificationRequest;
    try {
      requestBody = await req.json();
    } catch {
      return respond({ error: "Invalid request" }, 400);
    }
    const { type, data } = requestBody ?? {};
    if (!["assignment_graded", "new_assignment", "submission_flagged", "deadline_reminder"].includes(type)) {
      return respond({ error: "Invalid notification type" }, 400);
    }
    if (!data || typeof data !== "object") return respond({ error: "Invalid request" }, 400);
    if (isServiceCall && type !== "deadline_reminder") return respond({ error: "Forbidden" }, 403);

    if (type === "assignment_graded" || type === "submission_flagged") {
      if (!isUuid(data.submissionId)) return respond({ error: "A valid submission is required" }, 400);
      const { data: submission, error: submissionError } = await admin.from("submissions")
        .select("id, student_profile_id, assignment_id, marks, feedback, ai_risk_level, ai_similarity_score, ai_flagged_sections")
        .eq("id", data.submissionId)
        .maybeSingle();
      if (submissionError || !submission) return respond({ error: "Submission not found" }, 404);

      const assignment = await getAssignment(admin, submission.assignment_id);
      if (!assignment) return respond({ error: "Assignment not found" }, 404);
      if (!callerRole || !(await canManageAssignment(admin, assignment, callerRole, callerProfileId))) {
        return respond({ error: "Forbidden" }, 403);
      }

      const { data: student, error: studentError } = await admin.from("profiles")
        .select("id, email, full_name, phone_number")
        .eq("id", submission.student_profile_id)
        .eq("role", "student")
        .maybeSingle();
      if (studentError || !student?.email) return respond({ error: "Student contact not found" }, 404);
      const { data: studentDetails } = await admin.from("student_details")
        .select("phone_number")
        .eq("profile_id", student.id)
        .maybeSingle();
      const phone = studentDetails?.phone_number || student.phone_number;
      const title = escapeHtml(assignment.title);
      const name = escapeHtml(student.full_name || "Student");

      if (type === "assignment_graded") {
        if (submission.marks === null || submission.marks === undefined) {
          return respond({ error: "The submission has not been graded" }, 409);
        }
        const feedback = submission.feedback ? `<div style="margin-top:16px"><strong>Feedback</strong><p>${escapeHtml(submission.feedback)}</p></div>` : "";
        const html = mailFrame("Assignment graded", `<p>Hello ${name},</p><p>Your submission for <strong>${title}</strong> has been reviewed.</p><p><strong>Score:</strong> ${escapeHtml(submission.marks)} marks</p>${feedback}<p>Please sign in to your portal for details.</p>`);
        await sendEmails([student.email], `Your assignment "${assignment.title}" has been graded`, html);
        if (phone) await sendSms(phone, `Academic Hub: Your assignment "${assignment.title}" has been graded. Score: ${submission.marks} marks. Check your portal.`);
        return respond({ success: true, count: 1 });
      }

      const riskLevel = submission.ai_risk_level === "high" ? "high" : submission.ai_risk_level === "medium" ? "medium" : null;
      if (!riskLevel) return respond({ error: "The submission does not have a review alert" }, 409);
      const concerns = Array.isArray(submission.ai_flagged_sections)
        ? submission.ai_flagged_sections.map((concern: unknown) => `<li>${escapeHtml(concern)}</li>`).join("")
        : "";
      const score = Number.isFinite(Number(submission.ai_similarity_score))
        ? `<p>Consistency score: ${escapeHtml(submission.ai_similarity_score)}%</p>`
        : "";
      const html = mailFrame("Submission needs review", `<p>Hello ${name},</p><p>Your submission for <strong>${title}</strong> needs faculty review.</p>${score}${concerns ? `<ul>${concerns}</ul>` : ""}<p>Please check your portal for details.</p>`, riskLevel === "high" ? "#b91c1c" : "#b45309");
      await sendEmails([student.email], `Your submission for "${assignment.title}" needs review`, html);
      if (phone) await sendSms(phone, `Academic Hub: Your submission for "${assignment.title}" needs faculty review. Please check your portal.`);
      return respond({ success: true, count: 1 });
    }

    if (!isUuid(data.assignmentId)) return respond({ error: "A valid assignment is required" }, 400);
    const assignment = await getAssignment(admin, data.assignmentId);
    if (!assignment) return respond({ error: "Assignment not found" }, 404);
    if (!isServiceCall && (!callerRole || !(await canManageAssignment(admin, assignment, callerRole, callerProfileId)))) {
      return respond({ error: "Forbidden" }, 403);
    }

    let students = await getStudents(admin, assignment);
    if (type === "deadline_reminder") {
      const { data: submitted, error: submittedError } = await admin.from("submissions")
        .select("student_profile_id")
        .eq("assignment_id", assignment.id);
      if (submittedError) throw new Error("Submission lookup failed");
      const submittedIds = new Set((submitted ?? []).map((row) => row.student_profile_id));
      students = students.filter((student) => !submittedIds.has(student.id));
    }
    if (students.length === 0) return respond({ success: true, count: 0 });

    const title = escapeHtml(assignment.title);
    const deadlineText = escapeHtml(formatDeadline(assignment.deadline));
    const sectionText = `${escapeHtml(assignment.branch)} · Year ${escapeHtml(assignment.year)} · Section ${escapeHtml(assignment.section)}`;
    let subject = "";
    let html = "";
    let smsMessage = "";

    if (type === "new_assignment") {
      subject = `New assignment: ${assignment.title}`;
      html = mailFrame("New assignment posted", `<h2>${title}</h2><p>${sectionText}</p><p><strong>Deadline:</strong> ${deadlineText}</p><p>Sign in to your portal to review the assignment and submit your work before the deadline.</p>`, "#047857");
      smsMessage = `Academic Hub: New assignment "${assignment.title}" posted. Deadline: ${formatDeadline(assignment.deadline)}. Sign in to submit.`;
    } else {
      const hours = Math.max(0, Math.round((new Date(assignment.deadline).getTime() - Date.now()) / 3_600_000));
      subject = `Deadline reminder: ${assignment.title}`;
      html = mailFrame("Assignment deadline reminder", `<p><strong>${hours} hours remaining</strong></p><h2>${title}</h2><p>${sectionText}</p><p><strong>Deadline:</strong> ${deadlineText}</p><p>You have not submitted this assignment yet. Please sign in to your portal.</p>`, "#b45309");
      smsMessage = `Academic Hub: "${assignment.title}" deadline in ${hours} hours. Submit through your portal.`;
    }

    const emailCount = await sendEmails(students.map((student) => student.email), subject, html);
    let smsCount = 0;
    for (const student of students) {
      if (student.phone_number && await sendSms(student.phone_number, smsMessage)) smsCount += 1;
    }
    return respond({ success: true, count: emailCount, sms_count: smsCount });
  } catch {
    console.error("Notification processing failed");
    return respond({ error: "Could not process this notification" }, 500);
  }
};

serve(handler);