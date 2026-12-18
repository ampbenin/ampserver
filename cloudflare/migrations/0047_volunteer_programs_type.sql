-- Ajoute le type de programme (choisi par l'admin à la création) : VOLUNTEERING
-- (volontariat), RECRUITMENT (recrutement de personnel) ou EXPRESSION_OF_INTEREST
-- (manifestation d'intérêt). Les 3 types partagent exactement le même
-- fonctionnement (candidature, acceptation, suivi des tâches...) — seuls les
-- textes affichés au candidat changent selon le type (voir program.routes.js).
-- Tous les programmes existants sont du volontariat (seul type qui existait
-- avant cette migration), d'où le DEFAULT.
ALTER TABLE volunteer_programs ADD COLUMN program_type TEXT NOT NULL DEFAULT 'VOLUNTEERING';
