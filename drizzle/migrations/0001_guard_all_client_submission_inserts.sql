CREATE OR REPLACE FUNCTION public.protect_student_submission_insert()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF NULLIF(current_setting('request.jwt.claims', true), '')::json->>'role' = 'service_role' THEN
    RETURN NEW;
  END IF;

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
  RETURN NEW;
END;
$$;