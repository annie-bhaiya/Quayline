# Reproducing a filter evaluation

Use an isolated Python environment and install the requirements from privacy_layer. Read the options in run_pipeline.py before choosing a suite. Confirm that the input YAML matches the checksum in the heldout directory. A mismatch means the evaluation input changed.

Record each stage's decision and compare it with the expected action. For masking, measure recall over sensitive spans and precision over changed spans. For blocking, report missed secrets and unnecessary blocks separately. Run a second pass with the mock provider to check the final serialized body. Retain only synthetic examples in reports.
