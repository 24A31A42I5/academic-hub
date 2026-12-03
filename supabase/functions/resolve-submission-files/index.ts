import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.89.0";
import { canManageAssignedSection } from "../_shared/security/authorization.ts";

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version',
};

function errorResponse(message: string, status: number) {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
    const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    const supabaseAdmin = createClient(supabaseUrl, serviceKey);

    // Extract and verify token using admin client only
    const authHeader = req.headers.get('authorization') ?? '';
    const token = authHeader.replace('Bearer ', '').trim();

    if (!token) {
      return errorResponse('Missing authorization token', 401);
    }

    const { data: { user }, error: authError } = await supabaseAdmin.auth.getUser(token);
    if (authError || !user) {
      return errorResponse('Unauthorized', 401);
    }

    // Look up caller's profile
    const { data: callerProfile, error: profileError } = await supabaseAdmin
      .from('profiles')
      .select('id')
      .eq('user_id', user.id)
      .single();

    if (profileError || !callerProfile) {
      return errorResponse('Profile not found', 403);
    }

    const { data: roleRows, error: roleError } = await supabaseAdmin
      .from('user_roles')
      .select('role')
      .eq('user_id', user.id);
    if (roleError) return errorResponse('Forbidden', 403);
    const roles = (roleRows ?? []).map((row: { role: string }) => row.role);
    const callerRole = roles.includes('admin') ? 'admin' : roles.includes('faculty') ? 'faculty' : roles.includes('student') ? 'student' : null;

    const { submission_id } = await req.json();
    if (!submission_id) {
      return errorResponse('Missing submission_id', 400);
    }

    // Fetch submission
    const { data: submission, error: subError } = await supabaseAdmin
      .from('submissions')
      .select('student_profile_id, file_url, file_urls, assignment_id')
      .eq('id', submission_id)
      .single();

    if (subError || !submission) {
      return errorResponse('Submission not found', 404);
    }

    // Fetch assignment for faculty check
    const { data: assignment } = await supabaseAdmin
      .from('assignments')
      .select('faculty_profile_id, year, branch, section')
      .eq('id', submission.assignment_id)
      .single();

    // Authorization: student owner, faculty for assignment, or admin
    const isOwner = callerProfile.id === submission.student_profile_id;
    let isFaculty = false;
    if (callerRole === 'faculty' && assignment?.faculty_profile_id === callerProfile.id) {
      const { data: sectionMapping, error: mappingError } = await supabaseAdmin.from('faculty_sections')
        .select('id')
        .eq('faculty_profile_id', callerProfile.id)
        .eq('year', assignment.year)
        .eq('branch', assignment.branch)
        .eq('section', assignment.section)
        .maybeSingle();
      if (mappingError) return errorResponse('Forbidden', 403);
      isFaculty = canManageAssignedSection({
        role: callerRole,
        callerProfileId: callerProfile.id,
        assignmentFacultyProfileId: assignment.faculty_profile_id,
        hasActiveSectionMapping: Boolean(sectionMapping),
      });
    }
    const isAdmin = callerRole === 'admin';

    if (!isOwner && !isFaculty && !isAdmin) {
      return errorResponse('Forbidden', 403);
    }

    const { data: student } = await supabaseAdmin
      .from('profiles')
      .select('user_id')
      .eq('id', submission.student_profile_id)
      .single();
    if (!student?.user_id) return errorResponse('Student profile not found', 404);

    // Collect paths: prefer file_urls, fall back to file_url
    const rawPaths: string[] = submission.file_urls && submission.file_urls.length > 0
      ? submission.file_urls
      : submission.file_url
        ? [submission.file_url]
        : [];

    // Normalize and sign each path
    const signedUrls: string[] = [];
    for (const path of rawPaths) {
      let storagePath: string;

      if (path.startsWith('http')) {
        // Extract everything after /uploads/ and strip query params
        const match = path.split('/uploads/')[1];
        storagePath = match ? match.split('?')[0] : path;
      } else {
        storagePath = path;
      }

      if (storagePath.includes('..') || !storagePath.startsWith(`${student.user_id}/`)) {
        return errorResponse('File path is outside the student folder', 403);
      }

      const { data: signedData, error: signError } = await supabaseAdmin.storage
        .from('uploads')
        .createSignedUrl(storagePath, 600);

      if (signError || !signedData?.signedUrl) {
        console.error('Failed to sign URL for path:', storagePath, signError);
        continue;
      }

      signedUrls.push(signedData.signedUrl);
    }

    return new Response(JSON.stringify({ signed_urls: signedUrls }), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  } catch (err: any) {
    console.error('resolve-submission-files error:', err);
    return errorResponse(err.message || 'Internal error', 500);
  }
});
