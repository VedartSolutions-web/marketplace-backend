-- AlterTable
ALTER TABLE "seller_profiles" ADD COLUMN     "gst_doc_name" TEXT,
ADD COLUMN     "gst_doc_path" TEXT,
ADD COLUMN     "gst_doc_uploaded_at" TIMESTAMP(3),
ADD COLUMN     "pan_doc_name" TEXT,
ADD COLUMN     "pan_doc_path" TEXT,
ADD COLUMN     "pan_doc_uploaded_at" TIMESTAMP(3);
