import { Hono } from "hono";
import { cors } from "hono/cors";
import { exampleRouter } from "./routes/example.routes.js";
import { contactRouter } from "./routes/contact.routes.js";
import { newsletterRouter } from "./routes/newsletter.routes.js";
import { memberRouter } from "./routes/member.routes.js";
import { authRouter } from "./routes/gestionamp/auth.routes.js";
import { userRouter } from "./routes/gestionamp/user.routes.js";
import { coordinationRouter } from "./routes/gestionamp/coordination.routes.js";
import { institutionRouter } from "./routes/gestionamp/institution.routes.js";
import { activityRouter } from "./routes/gestionamp/activity.routes.js";
import { financeRouter } from "./routes/gestionamp/finance.routes.js";
import { reportRouter } from "./routes/gestionamp/report.routes.js";
import { dashboardRouter } from "./routes/gestionamp/dashboard.routes.js";
import { publicGestionampRouter } from "./routes/gestionamp/public.routes.js";
import { programmeRouter } from "./routes/cms/programme.routes.js";
import { institutionRouter as cmsInstitutionRouter } from "./routes/cms/institution.routes.js";
import { actionRouter } from "./routes/cms/action.routes.js";
import { articleRouter } from "./routes/cms/article.routes.js";
import { pageRouter } from "./routes/cms/page.routes.js";
import { campaignRouter } from "./routes/cms/campaign.routes.js";
import { jobRouter } from "./routes/cms/job.routes.js";
import { mediaRouter } from "./routes/cms/media.routes.js";
import { badgeCampaignRouter } from "./routes/cms/badgeCampaign.routes.js";
import { numsalAuthRouter } from "./routes/numsal/auth.routes.js";
import { numsalAdminRouter } from "./routes/numsal/admin.routes.js";
import { courseRouter } from "./routes/numsal/course.routes.js";
import { enrollmentRouter } from "./routes/numsal/enrollment.routes.js";
import { mentorNoteRouter } from "./routes/numsal/mentorNote.routes.js";
import { partnerRouter } from "./routes/numsal/partner.routes.js";
import { formTemplateRouter } from "./routes/numsal/formTemplate.routes.js";
import { homeStatRouter } from "./routes/numsal/homeStat.routes.js";
import { testimonialRouter } from "./routes/numsal/testimonial.routes.js";
import { volunteerAuthRouter } from "./routes/volunteer/auth.routes.js";
import { volunteerFormTemplateRouter } from "./routes/volunteer/formTemplate.routes.js";
import { programRouter as volunteerProgramRouter } from "./routes/volunteer/program.routes.js";
import { volunteerProgramPartnerRouter } from "./routes/volunteer/programPartner.routes.js";
import { applicationRouter as volunteerApplicationRouter } from "./routes/volunteer/application.routes.js";
import { taskRouter as volunteerTaskRouter } from "./routes/volunteer/task.routes.js";
import { volunteerDisciplineRouter } from "./routes/volunteer/discipline.routes.js";
import { siteSettingsRouter } from "./routes/siteSettings.routes.js";
import { personnelRouter } from "./routes/personnel.routes.js";
import { jobApplicationRouter } from "./routes/jobApplication.routes.js";
import { adminPartnerRouter } from "./routes/adminPartner.routes.js";
import { partnerFormRouter } from "./routes/partnerForm.routes.js";
import { adminNewsletterRouter } from "./routes/adminNewsletter.routes.js";
import { certificateRouter } from "./routes/certificate.routes.js";

// Format ESM requis par Cloudflare Workers ("modules" format) — confirme en
// conditions reelles via wrangler deploy le 2026-12-04 (Worker en prod sur
// amp-backend-workers.ampbenin.workers.dev).
const app = new Hono();

// Equivalent du `cors()` Express
app.use("*", cors());

app.get("/health", (c) => c.json({ status: "ok" }));

// Montage des routers par prefixe : un fichier router par domaine fonctionnel.
// Pour porter une vraie route Express, creer src/routes/<domaine>.routes.js
// sur le modele de example.routes.js (export ESM) puis la monter ici.
app.route("/api/example", exampleRouter);
app.route("/api/contact", contactRouter);
app.route("/api/newsletter", newsletterRouter);
// Express montait ce router sur "/api/members" (pluriel, voir ampserver.js) —
// corrige une divergence introduite lors du portage initial.
app.route("/api/members", memberRouter);
app.route("/gestionamp/api/auth", authRouter);
app.route("/gestionamp/api/users", userRouter);
app.route("/gestionamp/api/coordinations", coordinationRouter);
app.route("/gestionamp/api/institutions", institutionRouter);
app.route("/gestionamp/api/activities", activityRouter);
app.route("/gestionamp/api/finances", financeRouter);
app.route("/gestionamp/api/reports", reportRouter);
app.route("/gestionamp/api/dashboard", dashboardRouter);
app.route("/gestionamp/api/public", publicGestionampRouter);

app.route("/api/cms/programmes", programmeRouter);
app.route("/api/cms/institutions", cmsInstitutionRouter);
app.route("/api/cms/actions", actionRouter);
app.route("/api/cms/articles", articleRouter);
app.route("/api/cms/pages", pageRouter);
app.route("/api/cms/campaigns", campaignRouter);
app.route("/api/cms/jobs", jobRouter);
app.route("/api/cms/media", mediaRouter);
app.route("/api/cms/badge-campaigns", badgeCampaignRouter);

app.route("/numsal/api/auth", numsalAuthRouter);
app.route("/numsal/api/admin", numsalAdminRouter);
app.route("/numsal/api/courses", courseRouter);
app.route("/numsal/api/enrollments", enrollmentRouter);
app.route("/numsal/api/mentor-notes", mentorNoteRouter);
app.route("/numsal/api/partners", partnerRouter);
app.route("/numsal/api/form-templates", formTemplateRouter);
app.route("/numsal/api/home-stats", homeStatRouter);
app.route("/numsal/api/testimonials", testimonialRouter);

app.route("/api/volunteer-auth", volunteerAuthRouter);
app.route("/api/volunteer-form-templates", volunteerFormTemplateRouter);
app.route("/api/volunteer-programs", volunteerProgramRouter);
app.route("/api/volunteer-program-partner", volunteerProgramPartnerRouter);
app.route("/api/volunteer-applications", volunteerApplicationRouter);
app.route("/api/volunteer-tasks", volunteerTaskRouter);
app.route("/api/volunteer-discipline", volunteerDisciplineRouter);
app.route("/api/certificates", certificateRouter);

app.route("/api/site-settings", siteSettingsRouter);
app.route("/api/personnel", personnelRouter);
app.route("/api/job-applications", jobApplicationRouter);
app.route("/admin/partners", adminPartnerRouter);
app.route("/api/partner-form", partnerFormRouter);
app.route("/admin/newsletters", adminNewsletterRouter);

export default app;
