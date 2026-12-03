CREATE OR REPLACE FUNCTION public.has_role(_user_id uuid, _role public.app_role)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.user_roles
    WHERE user_id = _user_id
      AND user_id = (SELECT auth.uid())
      AND role = _role
  );
$$;

REVOKE EXECUTE ON FUNCTION public.has_role(uuid, public.app_role) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.has_role(uuid, public.app_role) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.faculty_can_view_profile(_faculty_user_id uuid, _profile_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.student_details sd
    JOIN public.faculty_sections fs
      ON fs.year = sd.year AND fs.branch = sd.branch AND fs.section = sd.section
    JOIN public.profiles fp ON fp.id = fs.faculty_profile_id
    WHERE fp.user_id = _faculty_user_id
      AND fp.user_id = (SELECT auth.uid())
      AND sd.profile_id = _profile_id
  );
$$;

REVOKE EXECUTE ON FUNCTION public.faculty_can_view_profile(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.faculty_can_view_profile(uuid, uuid) TO authenticated, service_role;

REVOKE INSERT, UPDATE, DELETE ON public.user_roles FROM authenticated;

DROP POLICY IF EXISTS "Users can insert their own profile" ON public.profiles;
CREATE POLICY "Students can create their own profile"
ON public.profiles
FOR INSERT
TO authenticated
WITH CHECK ((SELECT auth.uid()) = user_id AND role = 'student'::public.app_role);

DROP POLICY IF EXISTS "Faculty can view their assignments" ON public.assignments;
CREATE POLICY "Faculty can view assignments for assigned sections"
ON public.assignments
FOR SELECT
TO authenticated
USING ((SELECT public.faculty_owns_section(faculty_profile_id, year, branch, section)));

DROP POLICY IF EXISTS "Faculty can view and update submissions for their assignments" ON public.submissions;
CREATE POLICY "Faculty can view submissions for assigned sections"
ON public.submissions
FOR SELECT
TO authenticated
USING (
  EXISTS (
    SELECT 1
    FROM public.assignments a
    WHERE a.id = submissions.assignment_id
      AND (SELECT public.faculty_owns_section(a.faculty_profile_id, a.year, a.branch, a.section))
  )
);
CREATE POLICY "Faculty can create submissions for assigned sections"
ON public.submissions
FOR INSERT
TO authenticated
WITH CHECK (
  EXISTS (
    SELECT 1
    FROM public.assignments a
    WHERE a.id = submissions.assignment_id
      AND (SELECT public.faculty_owns_section(a.faculty_profile_id, a.year, a.branch, a.section))
  )
);
CREATE POLICY "Faculty can update submissions for assigned sections"
ON public.submissions
FOR UPDATE
TO authenticated
USING (
  EXISTS (
    SELECT 1
    FROM public.assignments a
    WHERE a.id = submissions.assignment_id
      AND (SELECT public.faculty_owns_section(a.faculty_profile_id, a.year, a.branch, a.section))
  )
)
WITH CHECK (
  EXISTS (
    SELECT 1
    FROM public.assignments a
    WHERE a.id = submissions.assignment_id
      AND (SELECT public.faculty_owns_section(a.faculty_profile_id, a.year, a.branch, a.section))
  )
);
CREATE POLICY "Faculty can delete submissions for assigned sections"
ON public.submissions
FOR DELETE
TO authenticated
USING (
  EXISTS (
    SELECT 1
    FROM public.assignments a
    WHERE a.id = submissions.assignment_id
      AND (SELECT public.faculty_owns_section(a.faculty_profile_id, a.year, a.branch, a.section))
  )
);

CREATE OR REPLACE FUNCTION public.protect_student_submission_insert()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF current_setting('request.jwt.claims', true)::json->>'role' = 'service_role' THEN
    RETURN NEW;
  END IF;

  IF public.has_role((SELECT auth.uid()), 'student'::public.app_role) THEN
    NEW.marks := NULL;
    NEW.feedback := NULL;
    NEW.status := 'pending';
    NEW.ai_similarity_score := NULL;
    NEW.ai_confidence_score := NULL;
    NEW.ai_risk_level := 'pending';
    NEW.ai_flagged_sections := NULL;
    NEW.ai_analysis_details := NULL;
    NEW.verified_at := NULL;
    NEW.page_verification_results := NULL;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS protect_student_submission_insert_trigger ON public.submissions;
CREATE TRIGGER protect_student_submission_insert_trigger
BEFORE INSERT ON public.submissions
FOR EACH ROW
EXECUTE FUNCTION public.protect_student_submission_insert();

REVOKE EXECUTE ON FUNCTION public.protect_student_submission_insert() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.protect_student_submission_insert() TO authenticated, service_role;